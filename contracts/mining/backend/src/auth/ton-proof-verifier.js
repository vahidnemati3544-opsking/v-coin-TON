'use strict';

const { createHash, createPublicKey, verify: verifyEd25519 } = require('node:crypto');
const {
  Address,
  Cell,
  contractAddress,
  loadStateInit,
  WalletContractV1R1,
  WalletContractV1R2,
  WalletContractV1R3,
  WalletContractV2R1,
  WalletContractV2R2,
  WalletContractV3R1,
  WalletContractV3R2,
  WalletContractV4,
  WalletContractV5Beta,
  WalletContractV5R1
} = require('@ton/ton');

const TON_PROOF_PREFIX = Buffer.from('ton-proof-item-v2/', 'utf8');
const TON_CONNECT_PREFIX = Buffer.from('ton-connect', 'utf8');
const MAINNET_NETWORK = '-239';
const MAX_PROOF_AGE_SECONDS = 600;
const MAX_FUTURE_SKEW_SECONDS = 60;
const MAX_STATE_INIT_BYTES = 16 * 1024;
const MAX_PAYLOAD_BYTES = 128;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function parseV1V2Data(slice) {
  slice.loadUint(32);
  return slice.loadBuffer(32);
}

function parseV3Data(slice) {
  slice.loadUint(32);
  slice.loadUint(32);
  return slice.loadBuffer(32);
}

function parseV4Data(slice) {
  slice.loadUint(32);
  slice.loadUint(32);
  return slice.loadBuffer(32);
}

function parseV5BetaData(slice) {
  slice.loadBoolean();
  slice.loadUint(32);
  slice.loadUintBig(80);
  return slice.loadBuffer(32);
}

function parseV5R1Data(slice) {
  slice.loadBoolean();
  slice.loadUint(32);
  slice.loadUint(32);
  return slice.loadBuffer(32);
}

// Only wallet code versions explicitly parsed here are accepted. Unknown code,
// WalletTg, and standalone-wallet variants fail closed; no arbitrary getter fallback.
const KNOWN_WALLETS = [
  { name: 'v1-r1', contract: WalletContractV1R1, parse: parseV1V2Data },
  { name: 'v1-r2', contract: WalletContractV1R2, parse: parseV1V2Data },
  { name: 'v1-r3', contract: WalletContractV1R3, parse: parseV1V2Data },
  { name: 'v2-r1', contract: WalletContractV2R1, parse: parseV1V2Data },
  { name: 'v2-r2', contract: WalletContractV2R2, parse: parseV1V2Data },
  { name: 'v3-r1', contract: WalletContractV3R1, parse: parseV3Data },
  { name: 'v3-r2', contract: WalletContractV3R2, parse: parseV3Data },
  { name: 'v4-r2', contract: WalletContractV4, parse: parseV4Data },
  { name: 'v5-beta', contract: WalletContractV5Beta, parse: parseV5BetaData },
  { name: 'v5-r1', contract: WalletContractV5R1, parse: parseV5R1Data }
].map(({ name, contract, parse }) => ({
  name,
  parse,
  code: contract.create({ workchain: 0, publicKey: Buffer.alloc(32) }).init.code
}));

function sha256(value) {
  return createHash('sha256').update(value).digest();
}

function constantTimeTextEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && require('node:crypto').timingSafeEqual(a, b);
}

function normalizeTimestamp(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return null;
}

function decodeCanonicalBase64(value, expectedLength) {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) return null;
  if (expectedLength !== undefined && decoded.length !== expectedLength) return null;
  return decoded;
}

function extractKnownWalletPublicKey(stateInit) {
  if (!stateInit?.code || !stateInit?.data) {
    throw new Error('TON_PROOF_STATE_INIT_UNSUPPORTED');
  }

  for (const wallet of KNOWN_WALLETS) {
    if (!wallet.code.equals(stateInit.code)) continue;
    const publicKey = wallet.parse(stateInit.data.beginParse());
    if (!Buffer.isBuffer(publicKey) || publicKey.length !== 32) {
      throw new Error('TON_PROOF_PUBLIC_KEY_INVALID');
    }
    return { publicKey, walletVersion: wallet.name };
  }

  throw new Error('TON_PROOF_WALLET_CODE_UNSUPPORTED');
}

function buildTonProofDigest({ address, domain, timestamp, payload }) {
  const domainBytes = Buffer.from(domain, 'utf8');
  const workchain = Buffer.alloc(4);
  workchain.writeInt32BE(address.workChain, 0);

  const domainLength = Buffer.alloc(4);
  domainLength.writeUInt32LE(domainBytes.length, 0);

  const timestampBytes = Buffer.alloc(8);
  timestampBytes.writeBigUInt64LE(BigInt(timestamp), 0);

  const message = Buffer.concat([
    TON_PROOF_PREFIX,
    workchain,
    address.hash,
    domainLength,
    domainBytes,
    timestampBytes,
    Buffer.from(payload, 'utf8')
  ]);

  return sha256(Buffer.concat([
    Buffer.from([0xff, 0xff]),
    TON_CONNECT_PREFIX,
    sha256(message)
  ]));
}

/**
 * Verify a Mainnet TON Connect ton_proof after its challenge has been
 * atomically consumed by ton-proof-challenges.js.
 *
 * expectedAddress MUST come from the server-side fixed role allowlist, never
 * from the request body. This module performs no RPC, signing, or broadcast.
 */
function verifyTonProof({
  request,
  expectedAddress,
  expectedDomain,
  expectedNonce,
  nowSeconds = Math.floor(Date.now() / 1000)
}) {
  try {
    if (!request || typeof request !== 'object' ||
        request.network !== MAINNET_NETWORK ||
        typeof expectedAddress !== 'string' ||
        typeof expectedDomain !== 'string' ||
        typeof expectedNonce !== 'string' ||
        !Number.isSafeInteger(nowSeconds)) {
      return { verified: false, reason: 'TON_PROOF_REQUEST_INVALID' };
    }

    const { address: addressText, public_key: advertisedPublicKey, proof } = request;
    if (typeof addressText !== 'string' || !proof || typeof proof !== 'object') {
      return { verified: false, reason: 'TON_PROOF_REQUEST_INVALID' };
    }

    const address = Address.parse(addressText);
    const wantedAddress = Address.parse(expectedAddress);
    if (!address.equals(wantedAddress)) {
      return { verified: false, reason: 'TON_PROOF_ADDRESS_MISMATCH' };
    }

    if (typeof proof.state_init !== 'string' ||
        Buffer.byteLength(proof.state_init, 'utf8') > MAX_STATE_INIT_BYTES) {
      return { verified: false, reason: 'TON_PROOF_STATE_INIT_INVALID' };
    }
    const stateInitCell = Cell.fromBase64(proof.state_init);
    const stateInit = loadStateInit(stateInitCell.beginParse());
    const derivedAddress = contractAddress(address.workChain, stateInit);
    if (!derivedAddress.equals(address)) {
      return { verified: false, reason: 'TON_PROOF_STATE_INIT_ADDRESS_MISMATCH' };
    }

    const { publicKey, walletVersion } = extractKnownWalletPublicKey(stateInit);
    if (advertisedPublicKey !== undefined) {
      if (typeof advertisedPublicKey !== 'string' ||
          !/^[0-9a-fA-F]{64}$/.test(advertisedPublicKey)) {
        return { verified: false, reason: 'TON_PROOF_PUBLIC_KEY_INVALID' };
      }
      const advertised = Buffer.from(advertisedPublicKey, 'hex');
      if (!require('node:crypto').timingSafeEqual(publicKey, advertised)) {
        return { verified: false, reason: 'TON_PROOF_PUBLIC_KEY_MISMATCH' };
      }
    }

    if (!proof.domain || proof.domain.value !== expectedDomain ||
        typeof proof.domain.value !== 'string' ||
        !Number.isInteger(proof.domain.lengthBytes) ||
        proof.domain.lengthBytes < 1 ||
        proof.domain.lengthBytes > 128) {
      return { verified: false, reason: 'TON_PROOF_DOMAIN_INVALID' };
    }
    const domainBytes = Buffer.from(proof.domain.value, 'utf8');
    if (domainBytes.length !== proof.domain.lengthBytes) {
      return { verified: false, reason: 'TON_PROOF_DOMAIN_LENGTH_MISMATCH' };
    }

    const timestamp = normalizeTimestamp(proof.timestamp);
    if (timestamp === null ||
        nowSeconds - timestamp > MAX_PROOF_AGE_SECONDS ||
        timestamp - nowSeconds > MAX_FUTURE_SKEW_SECONDS) {
      return { verified: false, reason: 'TON_PROOF_TIMESTAMP_INVALID' };
    }

    if (typeof proof.payload !== 'string' ||
        Buffer.byteLength(proof.payload, 'utf8') > MAX_PAYLOAD_BYTES ||
        !constantTimeTextEqual(proof.payload, expectedNonce)) {
      return { verified: false, reason: 'TON_PROOF_PAYLOAD_MISMATCH' };
    }

    const signature = decodeCanonicalBase64(proof.signature, 64);
    if (!signature) {
      return { verified: false, reason: 'TON_PROOF_SIGNATURE_INVALID' };
    }

    const digest = buildTonProofDigest({
      address,
      domain: proof.domain.value,
      timestamp,
      payload: proof.payload
    });
    const publicKeyObject = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
      format: 'der',
      type: 'spki'
    });
    if (!verifyEd25519(null, digest, publicKeyObject, signature)) {
      return { verified: false, reason: 'TON_PROOF_SIGNATURE_MISMATCH' };
    }

    return {
      verified: true,
      address: address.toRawString(),
      network: MAINNET_NETWORK,
      walletVersion
    };
  } catch {
    return { verified: false, reason: 'TON_PROOF_REJECTED' };
  }
}

module.exports = {
  MAINNET_NETWORK,
  MAX_PROOF_AGE_SECONDS,
  extractKnownWalletPublicKey,
  buildTonProofDigest,
  verifyTonProof
};
