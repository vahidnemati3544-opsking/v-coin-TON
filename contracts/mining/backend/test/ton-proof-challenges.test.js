'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTonProofChallengeService, ROLE_ADDRESSES } = require('../src/auth/ton-proof-challenges');

test('issues a Mainnet Founder challenge with a random nonce and only stores hashes', async () => {
  let inserted;
  const pool = {
    async query(sql, values) {
      inserted = { sql, values };
      return { rowCount: 1, rows: [] };
    }
  };
  const service = createTonProofChallengeService({
    pool,
    origin: 'https://proof.example.org',
    now: () => new Date('2026-12-03T10:00:00.000Z')
  });

  const challenge = await service.issue({ role: 'founder', sessionBinding: 's'.repeat(48) });
  assert.equal(challenge.role, 'founder');
  assert.equal(challenge.address, ROLE_ADDRESSES.founder);
  assert.equal(challenge.network, '-239');
  assert.equal(challenge.domain, 'proof.example.org');
  assert.equal(Buffer.from(challenge.nonce, 'base64url').length, 32);
  assert.equal(challenge.expiresAt, '2026-12-03T10:10:00.000Z');
  assert.equal(inserted.values[1].length, 64);
  assert.notEqual(inserted.values[1], challenge.nonce);
  assert.equal(inserted.values[6].length, 64);
  assert.notEqual(inserted.values[6], 's'.repeat(48));
  assert.match(inserted.sql, /INSERT INTO ton_proof_challenges/);
});

test('rejects unknown roles, absent session binding, and non-HTTPS origins', async () => {
  const pool = { async query() { return { rowCount: 1, rows: [] }; } };
  assert.throws(() => createTonProofChallengeService({ pool, origin: 'http://proof.example.org' }), /TON_PROOF_ORIGIN_INVALID/);
  const service = createTonProofChallengeService({ pool, origin: 'https://proof.example.org' });
  await assert.rejects(service.issue({ role: 'admin', sessionBinding: 's'.repeat(48) }), /TON_PROOF_ROLE_INVALID/);
  await assert.rejects(service.issue({ role: 'founder', sessionBinding: '' }), /TON_PROOF_SESSION_REQUIRED/);
});

test('challenge consumption is bound to the exact role, address, domain, origin and session', async () => {
  let queryValues;
  const pool = {
    async query(sql, values) {
      queryValues = values;
      return { rowCount: 1, rows: [{ challenge_id: values[0], role: values[2] }] };
    }
  };
  const service = createTonProofChallengeService({ pool, origin: 'https://proof.example.org' });
  const result = await service.consume({
    challengeId: '00000000-0000-4000-8000-000000000001',
    nonce: 'known-test-nonce',
    role: 'founder',
    address: ROLE_ADDRESSES.founder,
    domain: 'proof.example.org',
    origin: 'https://proof.example.org',
    sessionBinding: 'session-binding-value-long-enough'
  });
  assert.equal(result.role, 'founder');
  assert.equal(queryValues[1].length, 64);
  assert.equal(queryValues[6].length, 64);
});

test('rejects mismatched proof metadata before database consumption', async () => {
  let queried = false;
  const pool = { async query() { queried = true; return { rowCount: 0, rows: [] }; } };
  const service = createTonProofChallengeService({ pool, origin: 'https://proof.example.org' });
  const result = await service.consume({
    challengeId: 'id',
    nonce: 'nonce',
    role: 'founder',
    address: ROLE_ADDRESSES.treasury,
    domain: 'proof.example.org',
    origin: 'https://proof.example.org',
    sessionBinding: 'session-binding-value-long-enough'
  });
  assert.equal(result, null);
  assert.equal(queried, false);
});
