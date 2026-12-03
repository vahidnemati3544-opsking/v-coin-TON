BEGIN;

-- Durable, one-time TON Connect proof challenges. This table stores only
-- hashes of the random nonce and server-side session binding, never raw secrets.
CREATE TABLE IF NOT EXISTS ton_proof_challenges (
    challenge_id UUID PRIMARY KEY,
    nonce_hash CHAR(64) NOT NULL UNIQUE
        CHECK (nonce_hash ~ '^[0-9a-f]{64}$'),
    role VARCHAR(24) NOT NULL
        CHECK (role IN ('founder', 'treasury', 'mining_reserve', 'liquidity_market', 'ecosystem_marketing')),
    expected_address VARCHAR(68) NOT NULL,
    network_id INTEGER NOT NULL DEFAULT -239 CHECK (network_id = -239),
    dapp_domain VARCHAR(253) NOT NULL,
    dapp_origin VARCHAR(512) NOT NULL,
    session_binding_hash CHAR(64) NOT NULL
        CHECK (session_binding_hash ~ '^[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    CHECK (expires_at > created_at),
    CHECK (expires_at <= created_at + INTERVAL '10 minutes'),
    CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

CREATE INDEX IF NOT EXISTS idx_ton_proof_challenges_expiry
    ON ton_proof_challenges(expires_at)
    WHERE consumed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_ton_proof_challenges_session
    ON ton_proof_challenges(session_binding_hash, created_at DESC);

COMMIT;
