// Conformant transaction builder for oak-segment-consensus (see modes/mock/TRANSACTION-CONTRACT.md).
//
// The runtime is the authority. This module produces exactly what it verifies:
//   - signature: secp256k1 personal_sign by walletAddress, 65 bytes r‖s‖v (v = 27/28);
//   - write message signed verbatim; delete signs contentPath;
//   - the personal_sign prefix length is the message's UTF-8 byte length (standard EIP-191,
//     EthereumSignatureVerifier.hashMessage since a1741502c6; before it, Java String.length());
//   - ethereumTxHash defaults to proposalId, which is the mock settlement's transaction hash
//     (SimpleEvmBridge). Chain-backed callers pass the real settlement tx hash.
//
//
// Signed admission envelope (EIP-712, eth_signTypedData_v4; design w3-signed-envelope §2.1-2.4):
//   - buildEnvelopeWrite / buildEnvelopeDelete sign OakWrite / OakDelete typed data;
//   - proposalId = digest = keccak256(0x1901 ‖ domainSeparator ‖ hashStruct(value)), so the id
//     is a function of the signed content and cannot be replayed under another id;
//   - the domain is published by the validator (GET /v1/blockchain/config → envelopeDomain);
//     mock omits chainId. The legacy EIP-191 builders stay until the cluster policy flips.
//
// Test keys are deterministic and public by design: they exist so that local, mock and
// sepolia test traffic is signed by keys we hold. Never use them for real value.

import { createHash, createHmac, randomBytes } from 'node:crypto';

import * as secp from '@noble/secp256k1';

import { validatorAuthToken } from './validator-auth.mjs';

// Ethereum's Keccak-256 (not SHA3-256) needs OpenSSL >= 3.2, bundled from Node 24.5 (package.json engines).
const digest = (algorithm, bytes) => new Uint8Array(createHash(algorithm).update(bytes).digest());
const keccak256 = (bytes) => digest('keccak-256', bytes);

secp.hashes.hmacSha256 = (key, message) => new Uint8Array(createHmac('sha256', key).update(message).digest());
secp.hashes.sha256 = (bytes) => digest('sha256', bytes);

const ENCODER = new TextEncoder();
const PREFIX = '\u0019Ethereum Signed Message:\n';
export const DEFAULT_KEY_SEED = 'oak-chain-mock';

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const unhex = (value) => Uint8Array.from(Buffer.from(String(value).replace(/^0x/i, ''), 'hex'));

// A 32-byte value from bytes or 0x-hex; anything else is an error, never silently padded.
function bytes32(value, name) {
  const bytes = value instanceof Uint8Array ? value : (/^(0x)?[0-9a-fA-F]{64}$/.test(String(value)) ? unhex(value) : null);
  if (!bytes || bytes.length !== 32) throw new Error(`${name} must be 32 bytes (0x + 64 hex), got ${value}`);
  return bytes;
}

export function keccakHex(text) {
  return `0x${hex(keccak256(ENCODER.encode(text)))}`;
}

export function addressOf(privateKeyHex) {
  const publicKey = secp.getPublicKey(unhex(privateKeyHex), false);
  return `0x${hex(keccak256(publicKey.slice(1)).slice(-20))}`;
}

// Digest the runtime verifies: keccak256(prefix + utf8Length(message) + message), i.e. EIP-191.
export function runtimeMessageDigest(message) {
  const bytes = ENCODER.encode(String(message ?? ''));
  return keccak256(new Uint8Array([...ENCODER.encode(`${PREFIX}${bytes.length}`), ...bytes]));
}

// Sign a 32-byte digest: 65 bytes r‖s‖v with v = 27/28 (RFC 6979 nonces, low s, as ethers).
export function signDigest(digestBytes, privateKeyHex) {
  const signature = secp.sign(bytes32(digestBytes, 'digest'), unhex(privateKeyHex), { format: 'recovered', prehash: false });
  // noble 'recovered' layout is [recovery, r(32), s(32)]; Ethereum is r‖s‖v with v = 27 + recovery.
  const ethereum = new Uint8Array(65);
  ethereum.set(signature.slice(1, 65), 0);
  ethereum[64] = 27 + signature[0];
  return `0x${hex(ethereum)}`;
}

export function recoverDigestSigner(digestBytes, signatureHex) {
  const bytes = unhex(signatureHex);
  if (bytes.length !== 65) throw new Error(`signature must be 65 bytes, got ${bytes.length}`);
  const v = bytes[64] < 27 ? bytes[64] : bytes[64] - 27;
  const recovered = new Uint8Array(65);
  recovered[0] = v;
  recovered.set(bytes.slice(0, 64), 1);
  const publicKey = secp.recoverPublicKey(recovered, bytes32(digestBytes, 'digest'), { prehash: false });
  const uncompressed = secp.Point.fromBytes(publicKey).toBytes(false);
  return `0x${hex(keccak256(uncompressed.slice(1)).slice(-20))}`;
}

export function personalSign(message, privateKeyHex) {
  return signDigest(runtimeMessageDigest(message), privateKeyHex);
}

export function recoverSigner(message, signatureHex) {
  return recoverDigestSigner(runtimeMessageDigest(message), signatureHex);
}

export function testKey(index = 0, seed = DEFAULT_KEY_SEED) {
  let candidate = keccak256(ENCODER.encode(`oak-chain/test-key/${seed}/${index}`));
  while (!secp.utils.isValidSecretKey(candidate)) candidate = keccak256(candidate);
  const privateKey = `0x${hex(candidate)}`;
  return { address: addressOf(privateKey), index, privateKey, seed };
}

// First deterministic test key whose address starts with the given byte (shard prefix).
export function testKeyForPrefix(prefixHex, seed = DEFAULT_KEY_SEED, { maxTries = 50_000 } = {}) {
  const prefix = String(prefixHex).replace(/^0x/i, '').toLowerCase().padStart(2, '0');
  if (!/^[0-9a-f]{2}$/.test(prefix)) throw new Error(`prefix must be one byte of hex, got ${prefixHex}`);
  for (let index = 0; index < maxTries; index += 1) {
    const key = testKey(`prefix-${prefix}/${index}`, seed);
    if (key.address.slice(2, 4) === prefix) return key;
  }
  throw new Error(`no test key with prefix ${prefix} within ${maxTries} tries`);
}

export function newProposalId() {
  return `0x${randomBytes(32).toString('hex')}`;
}

// Optional enterprise namespace (federated clusters): the address root a listed writer writes into.
// Absent means the signer's own wallet. Sent as-is; the signature does not cover it.
function namespaceField(namespace) {
  if (namespace === undefined || namespace === null || namespace === '') return undefined;
  const value = String(namespace).toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(value)) throw new Error(`namespace must be a 0x-prefixed 20-byte address: ${namespace}`);
  return value;
}

function resolveKey({ key, keyIndex, prefix, seed }) {
  if (key) return { address: addressOf(key), privateKey: key };
  if (prefix !== undefined && prefix !== null && prefix !== '') return testKeyForPrefix(prefix, seed);
  return testKey(keyIndex ?? 0, seed);
}

// Form fields for POST /v1/propose-write. paymentTier is deliberately absent: the runtime
// does not read it; the tier comes from the settlement proof.
export function buildWrite({ contentType = 'page', ethereumTxHash, message, namespace, organization, proposalId = newProposalId(), ...keySpec } = {}) {
  if (message === undefined || message === null) throw new Error('write needs a message (it is what gets signed)');
  const signer = resolveKey(keySpec);
  const fields = {
    contentType,
    ethereumTxHash: ethereumTxHash ?? proposalId,
    message: String(message),
    proposalId,
    signature: personalSign(String(message), signer.privateKey),
    walletAddress: signer.address,
  };
  if (organization) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(organization)) throw new Error(`organization must match ^[a-zA-Z0-9_-]{1,64}$: ${organization}`);
    fields.organization = organization;
  }
  const ns = namespaceField(namespace);
  if (ns) fields.namespace = ns;
  return fields;
}

// Form fields for POST /v1/propose-delete. The signature binds contentPath (runtime fix
// fix/delete-signature-binds-content-path; matches oak-chain-sdk signDeleteProposal).
export function buildDelete({ contentPath, ethereumTxHash, namespace, proposalId = newProposalId(), ...keySpec } = {}) {
  if (!contentPath) throw new Error('delete needs a contentPath (it is what gets signed)');
  const signer = resolveKey(keySpec);
  const fields = {
    contentPath,
    ethereumTxHash: ethereumTxHash ?? proposalId,
    proposalId,
    signature: personalSign(contentPath, signer.privateKey),
    walletAddress: signer.address,
  };
  const ns = namespaceField(namespace);
  if (ns) fields.namespace = ns;
  return fields;
}

export function toForm(fields) {
  return new URLSearchParams(fields).toString();
}

// ---------------------------------------------------------------------------------------
// Signed admission envelope (EIP-712). Field order is the type definition: never reorder.

export const ENVELOPE_VERSION = 1;
export const ZERO_BYTES32 = `0x${'00'.repeat(32)}`;
const UINT64_MAX = (1n << 64n) - 1n;
const UINT256_MAX = (1n << 256n) - 1n;

export const ENVELOPE_TYPES = Object.freeze({
  OakWrite: Object.freeze([
    { name: 'wallet', type: 'address' },
    { name: 'namespace', type: 'string' },
    { name: 'organization', type: 'string' },
    { name: 'contentType', type: 'string' },
    { name: 'messageHash', type: 'bytes32' },
    { name: 'binarySha256', type: 'bytes32' },
    { name: 'binarySize', type: 'uint64' },
    { name: 'mimeType', type: 'string' },
    { name: 'createdAt', type: 'uint64' },
    { name: 'deadline', type: 'uint64' },
    { name: 'salt', type: 'bytes32' },
  ]),
  OakDelete: Object.freeze([
    { name: 'wallet', type: 'address' },
    { name: 'namespace', type: 'string' },
    { name: 'contentPath', type: 'string' },
    { name: 'deadline', type: 'uint64' },
    { name: 'salt', type: 'bytes32' },
  ]),
});

// EIP712Domain members in the order EIP-712 defines; only those present are part of the type.
const DOMAIN_FIELDS = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
  { name: 'salt', type: 'bytes32' },
];

function uint(value, max, name) {
  let number;
  try {
    number = BigInt(value);
  } catch (_error) {
    throw new Error(`${name} must be an unsigned integer, got ${value}`);
  }
  if (number < 0n || number > max) throw new Error(`${name} out of range: ${value}`);
  const out = new Uint8Array(32);
  for (let index = 31; index >= 0 && number > 0n; index -= 1) {
    out[index] = Number(number & 0xffn);
    number >>= 8n;
  }
  return out;
}

function encodeField({ name, type }, value) {
  switch (type) {
    case 'string':
      if (typeof value !== 'string') throw new Error(`${name} must be a string, got ${typeof value}`);
      return keccak256(ENCODER.encode(value));
    case 'bytes32':
      return bytes32(value, name);
    case 'address': {
      if (!/^0x[0-9a-fA-F]{40}$/.test(String(value))) throw new Error(`${name} must be a 0x-prefixed 20-byte address, got ${value}`);
      const out = new Uint8Array(32);
      out.set(unhex(value), 12);
      return out;
    }
    case 'uint64':
      return uint(value, UINT64_MAX, name);
    case 'uint256':
      return uint(value, UINT256_MAX, name);
    default:
      throw new Error(`unsupported EIP-712 type ${type}`);
  }
}

const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

function fieldsOf(primaryType) {
  const fields = ENVELOPE_TYPES[primaryType];
  if (!fields) throw new Error(`unknown envelope type ${primaryType} (expected ${Object.keys(ENVELOPE_TYPES).join(' or ')})`);
  return fields;
}

const typeString = (primaryType, fields) => `${primaryType}(${fields.map((field) => `${field.type} ${field.name}`).join(',')})`;

export function encodeType(primaryType) {
  return typeString(primaryType, fieldsOf(primaryType));
}

export function typeHash(primaryType) {
  return keccak256(ENCODER.encode(encodeType(primaryType)));
}

function encodeWith(primaryType, fields, value) {
  for (const field of fields) {
    if (value?.[field.name] === undefined || value[field.name] === null) throw new Error(`${primaryType}.${field.name} is missing`);
  }
  return concat([keccak256(ENCODER.encode(typeString(primaryType, fields))), ...fields.map((field) => encodeField(field, value[field.name]))]);
}

export function encodeData(primaryType, value) {
  return encodeWith(primaryType, fieldsOf(primaryType), value);
}

export function hashStruct(primaryType, value) {
  return keccak256(encodeData(primaryType, value));
}

export function domainSeparator(domain) {
  const fields = DOMAIN_FIELDS.filter((field) => domain?.[field.name] !== undefined && domain[field.name] !== null);
  if (!fields.some((field) => field.name === 'name')) throw new Error('envelope domain needs a name');
  return keccak256(encodeWith('EIP712Domain', fields, domain));
}

// keccak256(0x19 0x01 ‖ domainSeparator ‖ hashStruct(value)): what the wallet signs and the proposalId.
export function envelopeDigest(domain, primaryType, value) {
  return keccak256(concat([Uint8Array.of(0x19, 0x01), domainSeparator(domain), hashStruct(primaryType, value)]));
}

export const toHex = (bytes) => `0x${hex(bytes)}`;

// The validator's published domain, normalized: {name, version, chainId?, salt}. Mock has no chainId.
export function parseEnvelopeDomain(config) {
  const raw = config?.envelopeDomain ?? config?.data?.envelopeDomain ?? null;
  if (!raw || typeof raw !== 'object') return null;
  const domain = { name: String(raw.name), version: String(raw.version) };
  if (raw.chainId !== undefined && raw.chainId !== null && raw.chainId !== '') domain.chainId = Number(raw.chainId);
  if (raw.salt !== undefined && raw.salt !== null) domain.salt = `0x${String(raw.salt).replace(/^0x/i, '').toLowerCase()}`;
  if (domain.salt) bytes32(domain.salt, 'envelopeDomain.salt');
  if (domain.chainId !== undefined && !Number.isSafeInteger(domain.chainId)) throw new Error(`envelopeDomain.chainId is not an integer: ${raw.chainId}`);
  return domain;
}

// GET <base>/v1/blockchain/config with the validator token (like every other API call) → domain.
export async function fetchEnvelopeDomain(baseUrl, { authToken = validatorAuthToken(), fetchImpl = globalThis.fetch, timeoutMs = 5_000 } = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/v1/blockchain/config`;
  const response = await fetchImpl(url, {
    headers: { Accept: 'application/json', ...(authToken ? { Authorization: authToken } : {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`${url}: http ${response.status}`);
  const domain = parseEnvelopeDomain(await response.json());
  if (!domain) throw new Error(`${url} publishes no envelopeDomain (validator predates signed admission)`);
  return domain;
}

function requireDomain(domain) {
  if (!domain || typeof domain !== 'object' || !domain.name) {
    throw new Error('an envelope needs the cluster domain: pass `domain` (see fetchEnvelopeDomain / GET /v1/blockchain/config)');
  }
  return domain;
}

// The signed namespace string: "" for the signer's own wallet, else a lower-case address.
function envelopeNamespace(namespace) {
  return namespaceField(namespace) ?? '';
}

function envelopeOrganization(organization) {
  const value = organization === undefined || organization === null ? '' : String(organization);
  if (value !== '' && !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw new Error(`organization must match ^[a-zA-Z0-9_-]{1,64}$: ${organization}`);
  return value;
}

const nowSeconds = () => Math.floor(Date.now() / 1_000);
export const newSalt = () => `0x${randomBytes(32).toString('hex')}`;

function binaryOf(binary) {
  if (binary === undefined || binary === null) return null;
  if (typeof binary === 'string') return ENCODER.encode(binary);
  if (binary instanceof Uint8Array) return binary;
  if (binary instanceof ArrayBuffer) return new Uint8Array(binary);
  throw new Error('binary must be bytes (Uint8Array/Buffer/ArrayBuffer) or a string');
}

// The OakWrite value for a message and (optional) binary: what gets signed.
export function envelopeWriteValue({ binary, contentType = 'page', createdAt, deadline, message, mimeType, namespace, organization, salt, wallet }) {
  const bytes = binaryOf(binary);
  if (!bytes && mimeType) throw new Error('mimeType is only signed with a binary');
  return {
    wallet: String(wallet).toLowerCase(),
    namespace: envelopeNamespace(namespace),
    organization: envelopeOrganization(organization),
    contentType: String(contentType),
    messageHash: toHex(keccak256(ENCODER.encode(String(message)))),
    binarySha256: bytes ? toHex(digest('sha256', bytes)) : ZERO_BYTES32,
    binarySize: bytes ? bytes.length : 0,
    mimeType: bytes ? String(mimeType ?? 'application/octet-stream') : '',
    createdAt: Number(createdAt),
    deadline: Number(deadline),
    salt: toHex(bytes32(salt, 'salt')),
  };
}

// Form fields for an envelope write (POST /v1/propose-write). The binary is not a form field:
// send it as the multipart `file` part (toMultipart); its SHA-256 and size are signed. Every
// signed string is sent, empty ones included, so the validator hashes exactly what was signed.
// ethereumTxHash defaults to proposalId as for legacy writes (the mock settlement's tx hash).
export function buildEnvelopeWrite({
  binary, contentType = 'page', createdAt = Date.now(), deadline, domain, ethereumTxHash, message, mimeType, namespace, organization,
  salt = newSalt(), ttlSeconds = 3_600, ...keySpec
} = {}) {
  if (message === undefined || message === null) throw new Error('write needs a message (its hash is signed)');
  requireDomain(domain);
  const signer = resolveKey(keySpec);
  const value = envelopeWriteValue({
    binary, contentType, createdAt, deadline: deadline ?? nowSeconds() + ttlSeconds, message, mimeType, namespace, organization, salt, wallet: signer.address,
  });
  const digestBytes = envelopeDigest(domain, 'OakWrite', value);
  const proposalId = toHex(digestBytes);
  return {
    envelopeVersion: String(ENVELOPE_VERSION),
    walletAddress: value.wallet,
    signature: signDigest(digestBytes, signer.privateKey),
    proposalId,
    ethereumTxHash: ethereumTxHash ?? proposalId,
    createdAt: String(value.createdAt),
    deadline: String(value.deadline),
    salt: value.salt,
    message: String(message),
    contentType: value.contentType,
    organization: value.organization,
    namespace: value.namespace,
    mimeType: value.mimeType,
  };
}

// Form fields for an envelope delete (POST /v1/propose-delete): contentPath is signed exactly.
export function buildEnvelopeDelete({
  contentPath, deadline, domain, ethereumTxHash, namespace, salt = newSalt(), ttlSeconds = 3_600, ...keySpec
} = {}) {
  if (!contentPath) throw new Error('delete needs a contentPath (it is signed)');
  requireDomain(domain);
  const signer = resolveKey(keySpec);
  const value = {
    wallet: signer.address.toLowerCase(),
    namespace: envelopeNamespace(namespace),
    contentPath: String(contentPath),
    deadline: Number(deadline ?? nowSeconds() + ttlSeconds),
    salt: toHex(bytes32(salt, 'salt')),
  };
  const digestBytes = envelopeDigest(domain, 'OakDelete', value);
  const proposalId = toHex(digestBytes);
  return {
    envelopeVersion: String(ENVELOPE_VERSION),
    walletAddress: value.wallet,
    signature: signDigest(digestBytes, signer.privateKey),
    proposalId,
    ethereumTxHash: ethereumTxHash ?? proposalId,
    deadline: String(value.deadline),
    salt: value.salt,
    contentPath: value.contentPath,
    namespace: value.namespace,
  };
}

// Recompute an envelope from received form fields (and the received binary bytes), the way the
// validator's entry checkpoint does: the digest it implies, the signer it recovers, and whether
// the client's proposalId matches. Never throws on a malformed form; `error` says why instead.
export function verifyEnvelopeForm(domain, fields, { binary } = {}) {
  const get = (name) => (typeof fields?.get === 'function' ? fields.get(name) : fields?.[name]) ?? undefined;
  try {
    const primaryType = get('contentPath') !== undefined && get('message') === undefined ? 'OakDelete' : 'OakWrite';
    const value = primaryType === 'OakWrite'
      ? envelopeWriteValue({
        binary, contentType: get('contentType') ?? 'page', createdAt: get('createdAt'), deadline: get('deadline'), message: get('message') ?? '',
        mimeType: get('mimeType') ?? '', namespace: get('namespace') ?? '', organization: get('organization') ?? '', salt: get('salt'), wallet: get('walletAddress'),
      })
      : { contentPath: String(get('contentPath')), deadline: get('deadline'), namespace: envelopeNamespace(get('namespace')), salt: get('salt'), wallet: String(get('walletAddress')).toLowerCase() };
    const digestBytes = envelopeDigest(domain, primaryType, value);
    const proposalId = toHex(digestBytes);
    const signer = recoverDigestSigner(digestBytes, get('signature'));
    return {
      digest: proposalId, error: null, primaryType, proposalIdMatches: String(get('proposalId') ?? '').toLowerCase() === proposalId,
      signer, signerMatches: signer === String(get('walletAddress') ?? '').toLowerCase(), value,
    };
  } catch (error) {
    return { digest: null, error: error instanceof Error ? error.message : String(error), proposalIdMatches: false, signer: null, signerMatches: false };
  }
}

// The write path the validator derives from signed fields (design Q1; genesis 2.4.0 adds the collection):
// <namespace root>/<organization>/content/<collection>/<contentType>-<createdAt>-<proposalId[2..10]>.
// Only the node name is derived here; record.mjs (recordPath) places it in its collection, and the
// namespace root is the runtime's.
export function envelopeNodeName({ contentType = 'page', createdAt, proposalId }) {
  return `${contentType}-${createdAt}-${String(proposalId).slice(2, 10).toLowerCase()}`;
}

// multipart/form-data body: the form fields plus the binary as the `file` part.
export function toMultipart(fields, { bytes, filename = 'upload.bin', mimeType = 'application/octet-stream' } = {}) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, String(value));
  if (bytes !== undefined) body.append('file', new Blob([binaryOf(bytes)], { type: mimeType }), filename);
  return body;
}
