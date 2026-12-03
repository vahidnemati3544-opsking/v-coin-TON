'use strict';

const { randomBytes, createHash, randomUUID } = require('node:crypto');

const ROLE_ADDRESSES = Object.freeze({
  founder: 'UQAdW09EvIesUXt9jzLq1T32O0351TaczwWJQLGGmw4aWrzy',
  treasury: 'UQBEW5bLGbq0yVDOimgl6fpZbQkdla9Wk5b0tXyx69bmBktQ',
  mining_reserve: 'UQDMEIvklqeBW0Pn74sBHzOpoFGsSWDHE5NxZwfN-1KVsBD0',
  liquidity_market: 'UQA0_thi3mXZ6jFlHHBfnyjVmXayR3hsGx5PC43_fBOTzXWn',
  ecosystem_marketing: 'UQBQDb73DWWMGnxEr37TsqZSKNvVOC9MMwkvRmNY91LJqLsE'
});

const MAX_TTL_SECONDS = 600;

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function validateOrigin(origin) {
  if (typeof origin !== 'string' || origin.length > 512) {
    throw new TypeError('TON_PROOF_ORIGIN_INVALID');
  }

  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw new TypeError('TON_PROOF_ORIGIN_INVALID');
  }

  if (parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      parsed.origin !== origin) {
    throw new TypeError('TON_PROOF_ORIGIN_INVALID');
  }

  return { origin: parsed.origin, domain: parsed.hostname.toLowerCase() };
}

function createTonProofChallengeService({ pool, origin, ttlSeconds = MAX_TTL_SECONDS, now = () => new Date() }) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('TON_PROOF_POOL_REQUIRED');
  }

  const configuredOrigin = validateOrigin(origin);
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
    throw new TypeError('TON_PROOF_TTL_INVALID');
  }

  async function issue({ role, sessionBinding }) {
    const expectedAddress = ROLE_ADDRESSES[role];
    if (!expectedAddress) throw new TypeError('TON_PROOF_ROLE_INVALID');
    if (typeof sessionBinding !== 'string' || sessionBinding.length < 32 || sessionBinding.length > 512) {
      throw new TypeError('TON_PROOF_SESSION_REQUIRED');
    }

    const nonce = randomBytes(32).toString('base64url');
    const challengeId = randomUUID();
    const createdAt = now();
    const expiresAt = new Date(createdAt.getTime() + ttlSeconds * 1000);

    await pool.query(
      `INSERT INTO ton_proof_challenges
        (challenge_id, nonce_hash, role, expected_address, network_id,
         dapp_domain, dapp_origin, session_binding_hash, created_at, expires_at)
       VALUES ($1, $2, $3, $4, -239, $5, $6, $7, $8, $9)`,
      [
        challengeId,
        sha256(nonce),
        role,
        expectedAddress,
        configuredOrigin.domain,
        configuredOrigin.origin,
        sha256(sessionBinding),
        createdAt,
        expiresAt
      ]
    );

    return Object.freeze({
      challengeId,
      nonce,
      role,
      address: expectedAddress,
      network: '-239',
      domain: configuredOrigin.domain,
      origin: configuredOrigin.origin,
      expiresAt: expiresAt.toISOString()
    });
  }

  // Atomic compare-and-consume. Call only after request shape validation and
  // immediately before cryptographic verification; failed proofs stay consumed.
  async function consume({ challengeId, nonce, role, address, domain, origin: proofOrigin, sessionBinding }) {
    if (typeof challengeId !== 'string' ||
        typeof nonce !== 'string' ||
        typeof sessionBinding !== 'string' ||
        !ROLE_ADDRESSES[role] ||
        address !== ROLE_ADDRESSES[role] ||
        domain !== configuredOrigin.domain ||
        proofOrigin !== configuredOrigin.origin) {
      return null;
    }

    const result = await pool.query(
      `UPDATE ton_proof_challenges
          SET consumed_at = clock_timestamp()
        WHERE challenge_id = $1
          AND nonce_hash = $2
          AND role = $3
          AND expected_address = $4
          AND network_id = -239
          AND dapp_domain = $5
          AND dapp_origin = $6
          AND session_binding_hash = $7
          AND expires_at > clock_timestamp()
          AND consumed_at IS NULL
        RETURNING challenge_id, role, expected_address, network_id,
                  dapp_domain, dapp_origin, expires_at`,
      [
        challengeId,
        sha256(nonce),
        role,
        address,
        configuredOrigin.domain,
        configuredOrigin.origin,
        sha256(sessionBinding)
      ]
    );

    return result.rowCount === 1 ? result.rows[0] : null;
  }

  return Object.freeze({ issue, consume });
}

module.exports = {
  ROLE_ADDRESSES,
  MAX_TTL_SECONDS,
  createTonProofChallengeService,
  validateOrigin
};
