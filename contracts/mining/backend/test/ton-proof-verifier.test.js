'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const {
  Address,
  WalletContractV4,
  beginCell,
  storeStateInit
} = require('@ton/ton');
const { verifyTonProof } = require('../src/auth/ton-proof-verifier');

const DOMAIN = 'proof.example.org';
const NONCE = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const NOW = 1796292000;

function makeValidRequest() {
  const pair = generateKeyPairSync('ed25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  const publicKey = spki.subarray(spki.length - 32);
  const wallet = WalletContractV4.create({ workchain: 0, publicKey });
  const address = wallet.address;
  const stateInit = beginCell().store(storeStateInit(wallet.init)).endCell().toBoc().toString('base64');
  const request = {
    address: address.toRawString(),
    network: '-239',
    public_key: publicKey.toString('hex'),
    proof: {
      timestamp: NOW,
      domain: { lengthBytes: Buffer.byteLength(DOMAIN, 'utf8'), value: DOMAIN },
      payload: NONCE,
      signature: '',
      state_init: stateInit
    }
  };
  const digest = require('../src/auth/ton-proof-verifier').buildTonProofDigest({
    address: Address.parse(request.address),
    domain: DOMAIN,
    timestamp: NOW,
    payload: NONCE
  });
  request.proof.signature = sign(null, digest, pair.privateKey).toString('base64');
  return { request, expectedAddress: request.address };
}

test('accepts a valid Mainnet Ed25519 ton_proof for a recognized wallet StateInit', () => {
  const { request, expectedAddress } = makeValidRequest();
  const result = verifyTonProof({
    request,
    expectedAddress,
    expectedDomain: DOMAIN,
    expectedNonce: NONCE,
    nowSeconds: NOW
  });
  assert.equal(result.verified, true);
  assert.equal(result.network, '-239');
  assert.equal(result.walletVersion, 'v4-r2');
});

test('rejects a wrong network, address, domain, nonce, timestamp and signature', () => {
  const cases = [
    (r) => { r.network = '-3'; },
    (r) => { r.address = '0:' + '00'.repeat(32); },
    (r) => { r.proof.domain.value = 'attacker.example.org'; },
    (r) => { r.proof.payload = 'replayed-or-other-nonce'; },
    (r) => { r.proof.timestamp = NOW - 601; },
    (r) => { r.proof.signature = Buffer.alloc(64).toString('base64'); }
  ];

  for (const mutate of cases) {
    const { request, expectedAddress } = makeValidRequest();
    mutate(request);
    const result = verifyTonProof({
      request,
      expectedAddress,
      expectedDomain: DOMAIN,
      expectedNonce: NONCE,
      nowSeconds: NOW
    });
    assert.equal(result.verified, false);
  }
});

test('rejects a mismatched domain byte length and an altered advertised public key', () => {
  const { request, expectedAddress } = makeValidRequest();
  request.proof.domain.lengthBytes += 1;
  assert.equal(verifyTonProof({
    request, expectedAddress, expectedDomain: DOMAIN, expectedNonce: NONCE, nowSeconds: NOW
  }).verified, false);

  const second = makeValidRequest();
  second.request.public_key = '00'.repeat(32);
  assert.equal(verifyTonProof({
    request: second.request,
    expectedAddress: second.expectedAddress,
    expectedDomain: DOMAIN,
    expectedNonce: NONCE,
    nowSeconds: NOW
  }).verified, false);
});

test('rejects malformed or unsupported wallet StateInit without an RPC getter fallback', () => {
  const { request, expectedAddress } = makeValidRequest();
  request.proof.state_init = Buffer.from('not-a-boc').toString('base64');
  const result = verifyTonProof({
    request, expectedAddress, expectedDomain: DOMAIN, expectedNonce: NONCE, nowSeconds: NOW
  });
  assert.equal(result.verified, false);
});
