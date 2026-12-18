import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as secp from '@noble/secp256k1';

import {
  addressOf, buildDelete, buildEnvelopeDelete, buildEnvelopeWrite, buildWrite, domainSeparator, encodeType, envelopeDigest, envelopeNodeName,
  ENVELOPE_TYPES, fetchEnvelopeDomain, hashStruct, keccakHex, parseEnvelopeDomain, personalSign, recoverDigestSigner, recoverSigner,
  runtimeMessageDigest, signDigest, testKey, testKeyForPrefix, toForm, toHex, toMultipart, typeHash, verifyEnvelopeForm,
} from '../src/tx.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jar = process.env.OAK_CONSENSUS_JAR || path.resolve(repoRoot, '../jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar');
const HARDHAT_0 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

test('keys, signatures and recovery follow Ethereum conventions', () => {
  assert.equal(addressOf(HARDHAT_0), '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266');
  // EIP-191 vector: Hardhat account #0 signing "hello" (ASCII, so runtime and standard prefixes agree).
  assert.equal(
    personalSign('hello', HARDHAT_0),
    '0xf16ea9a3478698f695fd1401bfe27e9e4a7e8e3da94aa72b021125e31fa899cc573c48ea3fe1d4ab61a9db10c19032026e3ed2dbccba5a178235ac27f94504311c',
  );
  for (const message of ['', 'plain', 'quotes "a" \\b', 'ünïcødé ✓', 'astral 🌳']) {
    assert.equal(recoverSigner(message, personalSign(message, HARDHAT_0)), addressOf(HARDHAT_0), message);
  }
  assert.deepEqual(testKey(3), testKey(3), 'test keys are deterministic');
  assert.notEqual(testKey(3).address, testKey(4).address);
  assert.notEqual(testKey(3, 'other-seed').address, testKey(3).address);
  assert.equal(testKeyForPrefix('7f').address.slice(2, 4), '7f');
  assert.equal(testKeyForPrefix('0x00').address.slice(2, 4), '00');
});

test('write and delete transactions carry exactly the fields the runtime contract defines', () => {
  const write = buildWrite({ keyIndex: 1, message: 'm', organization: 'Org_1-x' });
  assert.deepEqual(Object.keys(write).sort(), ['contentType', 'ethereumTxHash', 'message', 'organization', 'proposalId', 'signature', 'walletAddress']);
  assert.match(write.proposalId, /^0x[0-9a-f]{64}$/);
  assert.equal(write.ethereumTxHash, write.proposalId, 'mock settlement tx hash is the proposal id');
  assert.equal(write.walletAddress, testKey(1).address);
  assert.equal(recoverSigner('m', write.signature), write.walletAddress);
  assert.equal('paymentTier' in write, false, 'paymentTier is not read by the runtime');
  assert.throws(() => buildWrite({ message: 'm', organization: 'bad org' }), /organization must match/);
  assert.throws(() => buildWrite({}), /needs a message/);
  const chainBacked = buildWrite({ ethereumTxHash: '0xabc12345', message: 'm', proposalId: `0x${'1'.repeat(64)}` });
  assert.equal(chainBacked.ethereumTxHash, '0xabc12345');

  const del = buildDelete({ contentPath: '/oak-chain/a/b', keyIndex: 2 });
  assert.equal(recoverSigner('/oak-chain/a/b', del.signature), testKey(2).address, 'delete signs contentPath');
  assert.throws(() => buildDelete({}), /needs a contentPath/);
  assert.match(toForm({ message: 'a "b" & c=d' }), /^message=a\+%22b%22\+%26\+c%3Dd$/);
});

test('the optional federation namespace is sent lower-cased, validated, and never signed', () => {
  const namespace = testKey(3).address;
  const write = buildWrite({ keyIndex: 4, message: 'm', namespace: namespace.toUpperCase().replace('0X', '0x') });
  assert.equal(write.namespace, namespace);
  assert.equal(write.walletAddress, testKey(4).address, 'the signer stays the writer, not the namespace');
  assert.equal(recoverSigner('m', write.signature), write.walletAddress);
  assert.equal('namespace' in buildWrite({ message: 'm' }), false, 'absent by default (the signer\'s own wallet)');
  assert.throws(() => buildWrite({ message: 'm', namespace: '0x1234' }), /namespace must be/);

  const del = buildDelete({ contentPath: '/oak-chain/a/b', keyIndex: 4, namespace });
  assert.equal(del.namespace, namespace);
  assert.equal(recoverSigner('/oak-chain/a/b', del.signature), testKey(4).address);
  assert.equal('namespace' in buildDelete({ contentPath: '/x' }), false);
});

function prefixedSign(message, privateKeyHex, length) {
  const bytes = new TextEncoder().encode(message);
  const digest = createHash('keccak-256').update(new Uint8Array([...new TextEncoder().encode(`\u0019Ethereum Signed Message:\n${length}`), ...bytes])).digest();
  const recovered = secp.sign(digest, Uint8Array.from(Buffer.from(privateKeyHex.slice(2), 'hex')), { format: 'recovered', prehash: false });
  return `0x${Buffer.from([...recovered.slice(1), 27 + recovered[0]]).toString('hex')}`;
}

const standardEip191Sign = (message, key) => prefixedSign(message, key, new TextEncoder().encode(message).length);
// What the runtime verified before a1741502c6 (Java String.length(), UTF-16 code units).
const utf16LengthSign = (message, key) => prefixedSign(message, key, message.length);

const javaReady = existsSync(jar)
  && spawnSync('javac', ['-version']).status === 0
  && spawnSync('java', ['-version']).status === 0;

test('the validator jar\'s own EthereumSignatureVerifier accepts what this builder signs', { skip: javaReady ? false : 'needs the built oak-segment-consensus jar plus java/javac', timeout: 120_000 }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-tx-verify-'));
  try {
    await writeFile(path.join(dir, 'VerifyVectors.java'), `
import org.apache.jackrabbit.oak.segment.consensus.security.EthereumSignatureVerifier;
import java.io.*; import java.nio.charset.StandardCharsets; import java.util.Base64;
public class VerifyVectors {
  public static void main(String[] a) throws Exception {
    if (!EthereumSignatureVerifier.isFullVerificationAvailable()) { System.out.println("UNAVAILABLE"); return; }
    BufferedReader r = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
    for (String line; (line = r.readLine()) != null; ) {
      String[] p = line.split("\\t");
      String m = new String(Base64.getDecoder().decode(p[0]), StandardCharsets.UTF_8);
      System.out.println("RESULT " + EthereumSignatureVerifier.verifySignature(m, p[1], p[2]));
    }
  }
}`);
    const compiled = spawnSync('javac', ['-proc:none', '-cp', jar, '-d', dir, path.join(dir, 'VerifyVectors.java')], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr);

    const signer = testKey(5);
    const other = testKey(6);
    const write = buildWrite({ keyIndex: 5, message: 'F1-01b {"quote":"a \\"b\\" c"} ünïcødé ✓ 漢字 🌳' });
    const del = buildDelete({ contentPath: '/oak-chain/aa/bb/cc/x/content/page-1', keyIndex: 5 });
    const vectors = [
      ['ascii', 'hello oak', personalSign('hello oak', signer.privateKey), true],
      ['empty', '', personalSign('', signer.privateKey), true],
      ['write with quotes/unicode/astral', write.message, write.signature, true],
      ['delete over contentPath', del.contentPath, del.signature, true],
      ['long', 'x'.repeat(5_000), personalSign('x'.repeat(5_000), signer.privateKey), true],
      ['wrong signer', 'hello oak', personalSign('hello oak', other.privateKey), false],
      ['wrong message', 'tampered', personalSign('hello oak', signer.privateKey), false],
      // The runtime verifies standard EIP-191 (UTF-8 byte length) since a1741502c6; the old
      // UTF-16-length prefix now fails for non-ASCII messages.
      ['standard EIP-191, ascii', 'hello oak', standardEip191Sign('hello oak', signer.privateKey), true],
      ['standard EIP-191, non-ascii', 'ünïcødé 🌳', standardEip191Sign('ünïcødé 🌳', signer.privateKey), true],
      ['utf-16 length prefix, non-ascii', 'ünïcødé 🌳', utf16LengthSign('ünïcødé 🌳', signer.privateKey), false],
    ];
    const input = vectors.map(([, message, signature]) => [Buffer.from(message, 'utf8').toString('base64'), signature, signer.address].join('\t')).join('\n');
    const output = await new Promise((resolve, reject) => {
      const child = spawn('java', ['-cp', `${jar}${path.delimiter}${dir}`, 'VerifyVectors'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.on('error', reject);
      child.on('exit', () => resolve(stdout));
      child.stdin.end(`${input}\n`);
    });
    assert.doesNotMatch(output, /UNAVAILABLE/, 'Bouncy Castle verification must be available in the jar');
    const results = output.split('\n').filter((line) => line.startsWith('RESULT ')).map((line) => line === 'RESULT true');
    assert.equal(results.length, vectors.length, output);
    vectors.forEach(([name, , , expected], index) => assert.equal(results[index], expected, name));
    assert.ok(runtimeMessageDigest('x').length === 32);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// ---------------------------------------------------------------------------------------
// Signed admission envelope (EIP-712). Golden vectors from ethers 6.15 (fixtures/oak-envelope-vectors.json,
// generated by an independent reference implementation): this builder must reproduce them byte for byte.

const VECTORS = JSON.parse(readFileSync(path.join(repoRoot, 'fixtures/oak-envelope-vectors.json'), 'utf8'));
const JPEG = readFileSync(path.join(repoRoot, 'fixtures/binaries/do-it-live.jpeg'));

test('EIP-712: the type definitions are the design\'s, field for field', () => {
  assert.deepEqual(ENVELOPE_TYPES, VECTORS.types);
  assert.equal(encodeType('OakDelete'), 'OakDelete(address wallet,string namespace,string contentPath,uint64 deadline,bytes32 salt)');
  assert.equal(toHex(typeHash('OakWrite')), keccakHex(encodeType('OakWrite')));
  assert.throws(() => encodeType('OakBatch'), /unknown envelope type/);
});

for (const vector of VECTORS.cases) {
  test(`EIP-712 golden vector ${vector.name}: domain separator, struct hash, digest and signature`, () => {
    assert.equal(toHex(domainSeparator(vector.domain)), vector.domainSeparator);
    assert.equal(toHex(hashStruct(vector.primaryType, vector.value)), vector.structHash);
    const digest = envelopeDigest(vector.domain, vector.primaryType, vector.value);
    assert.equal(toHex(digest), vector.digest);
    assert.equal(vector.proposalId, vector.digest, 'the proposal id is the digest');
    assert.equal(signDigest(digest, VECTORS.signer.privateKey), vector.signature);
    assert.equal(recoverDigestSigner(digest, vector.signature), vector.recovered);
    if (vector.message !== undefined) assert.equal(vector.value.messageHash, keccakHex(vector.message), 'messageHash is keccak256 of the UTF-8 message');
  });
}

test('EIP-712: the builders reproduce the golden vectors from message, binary bytes and path', () => {
  const key = VECTORS.signer.privateKey;
  const byName = Object.fromEntries(VECTORS.cases.map((vector) => [vector.name, vector]));

  const text = byName['mock-write-text'];
  const write = buildEnvelopeWrite({
    contentType: text.value.contentType, createdAt: text.value.createdAt, deadline: text.value.deadline, domain: text.domain, key,
    message: text.message, organization: text.value.organization, salt: text.value.salt,
  });
  assert.deepEqual(Object.keys(write).sort(), [
    'contentType', 'createdAt', 'deadline', 'envelopeVersion', 'ethereumTxHash', 'message', 'mimeType', 'namespace', 'organization', 'proposalId', 'salt', 'signature', 'walletAddress',
  ]);
  assert.equal(write.envelopeVersion, '1');
  assert.equal(write.proposalId, text.digest);
  assert.equal(write.signature, text.signature);
  assert.equal(write.ethereumTxHash, write.proposalId, 'mock settlement tx hash is the proposal id');
  assert.equal(write.walletAddress, VECTORS.signer.address);
  assert.equal(write.namespace, '');
  assert.equal(write.mimeType, '');

  // UTF-8 message and a binary: the JPEG fixture is the vector's binary (sha256 ed06f9cb…, 22216 bytes).
  const binary = byName['sepolia-write-binary-utf8'];
  const withBinary = buildEnvelopeWrite({
    binary: JPEG, contentType: binary.value.contentType, createdAt: binary.value.createdAt, deadline: binary.value.deadline, domain: binary.domain, key,
    message: binary.message, mimeType: binary.value.mimeType, salt: binary.value.salt,
  });
  assert.equal(withBinary.proposalId, binary.digest);
  assert.equal(withBinary.signature, binary.signature);
  assert.equal(withBinary.message, 'naïve ☕ — 写');
  assert.equal('binarySha256' in withBinary, false, 'the binary travels as the multipart file, its hash is only signed');

  for (const name of ['mock-delete', 'local-delete-other-namespace']) {
    const vector = byName[name];
    const del = buildEnvelopeDelete({
      contentPath: vector.value.contentPath, deadline: vector.value.deadline, domain: vector.domain, key, namespace: vector.value.namespace, salt: vector.value.salt,
    });
    assert.deepEqual(Object.keys(del).sort(), ['contentPath', 'deadline', 'envelopeVersion', 'ethereumTxHash', 'namespace', 'proposalId', 'salt', 'signature', 'walletAddress']);
    assert.equal(del.proposalId, vector.digest, name);
    assert.equal(del.signature, vector.signature, name);
  }
});

test('EIP-712: round trip, and every tamper changes the digest the validator recomputes', () => {
  const domain = { name: 'Oak Chain', salt: `0x${'5a'.repeat(32)}`, version: '1' };
  const signer = testKey(7);
  const write = buildEnvelopeWrite({ domain, keyIndex: 7, message: 'ünïcødé ✓ 漢字 🌳 "q"', organization: 'Org_1' });
  assert.match(write.salt, /^0x[0-9a-f]{64}$/, 'a random salt by default');
  assert.notEqual(buildEnvelopeWrite({ domain, keyIndex: 7, message: 'same' }).proposalId, buildEnvelopeWrite({ domain, keyIndex: 7, message: 'same' }).proposalId,
    'the same content twice gets two proposal ids');
  const ok = verifyEnvelopeForm(domain, write);
  assert.deepEqual([ok.error, ok.proposalIdMatches, ok.signer, ok.signerMatches], [null, true, signer.address, true]);
  assert.ok(Number(write.deadline) > Date.now() / 1_000 && Number(write.deadline) <= Date.now() / 1_000 + 3_600);
  assert.ok(Math.abs(Number(write.createdAt) - Date.now()) < 60_000, 'createdAt is client time in ms');
  assert.equal(verifyEnvelopeForm(domain, new URLSearchParams(toForm(write))).proposalIdMatches, true, 'survives form encoding');

  const replayed = verifyEnvelopeForm(domain, { ...write, proposalId: `0x${'1'.repeat(64)}` });
  assert.equal(replayed.proposalIdMatches, false, 'a new proposalId does not match the signed content');
  assert.equal(replayed.digest, write.proposalId);
  assert.equal(verifyEnvelopeForm(domain, { ...write, message: `${write.message}!` }).proposalIdMatches, false, 'tampered message');
  assert.equal(verifyEnvelopeForm(domain, { ...write, organization: 'Other' }).proposalIdMatches, false, 'tampered organization');
  assert.equal(verifyEnvelopeForm({ ...domain, salt: `0x${'5b'.repeat(32)}` }, write).proposalIdMatches, false, 'another cluster');
  assert.equal(verifyEnvelopeForm({ ...domain, chainId: 31337 }, write).proposalIdMatches, false, 'a chain domain never verifies a mock envelope');
  const impostor = verifyEnvelopeForm(domain, { ...write, walletAddress: testKey(8).address });
  assert.equal(impostor.signerMatches, false, 'claiming another wallet');

  const bytes = Uint8Array.from([1, 2, 3, 4]);
  const upload = buildEnvelopeWrite({ binary: bytes, domain, keyIndex: 7, message: 'file', mimeType: 'application/pdf' });
  assert.equal(upload.mimeType, 'application/pdf');
  assert.equal(verifyEnvelopeForm(domain, upload, { binary: bytes }).proposalIdMatches, true);
  assert.equal(verifyEnvelopeForm(domain, upload, { binary: Uint8Array.from([1, 2, 3, 5]) }).proposalIdMatches, false, 'swapped binary, same size');
  assert.equal(verifyEnvelopeForm(domain, upload).proposalIdMatches, false, 'binary dropped');
  assert.equal(buildEnvelopeWrite({ binary: bytes, domain, keyIndex: 7, message: 'f' }).mimeType, 'application/octet-stream');
  const multipart = toMultipart(upload, { bytes, filename: 'a.pdf', mimeType: 'application/pdf' });
  assert.equal(multipart.get('proposalId'), upload.proposalId);
  assert.equal(multipart.get('file').size, 4);

  const del = buildEnvelopeDelete({ contentPath: '/oak-chain/a/b', domain, keyIndex: 7, namespace: testKey(3).address.toUpperCase().replace('0X', '0x') });
  assert.equal(del.namespace, testKey(3).address, 'namespace is signed lower-cased');
  assert.equal(verifyEnvelopeForm(domain, del).proposalIdMatches, true);
  assert.equal(verifyEnvelopeForm(domain, del).primaryType, 'OakDelete');
  assert.equal(verifyEnvelopeForm(domain, { ...del, contentPath: '/oak-chain/a/c' }).proposalIdMatches, false, 'delete binds its path');

  assert.equal(envelopeNodeName({ contentType: 'page', createdAt: 1797552581159, proposalId: '0x7233061Aabcdef' }), 'page-1797552581159-7233061a');
});

test('EIP-712: inputs the signature cannot represent are refused before signing', () => {
  const domain = { name: 'Oak Chain', salt: `0x${'5a'.repeat(32)}`, version: '1' };
  assert.throws(() => buildEnvelopeWrite({ keyIndex: 1, message: 'm' }), /needs the cluster domain/);
  assert.throws(() => buildEnvelopeWrite({ domain, keyIndex: 1 }), /needs a message/);
  assert.throws(() => buildEnvelopeWrite({ domain, keyIndex: 1, message: 'm', mimeType: 'image/png' }), /only signed with a binary/);
  assert.throws(() => buildEnvelopeWrite({ domain, keyIndex: 1, message: 'm', salt: '0x1234' }), /salt must be 32 bytes/);
  assert.throws(() => buildEnvelopeWrite({ deadline: 2 ** 64 + 1, domain, keyIndex: 1, message: 'm' }), /out of range/);
  assert.throws(() => buildEnvelopeWrite({ domain, keyIndex: 1, message: 'm', organization: 'bad org' }), /organization must match/);
  assert.throws(() => buildEnvelopeDelete({ domain, keyIndex: 1 }), /needs a contentPath/);
  assert.throws(() => buildEnvelopeDelete({ contentPath: '/x', domain, keyIndex: 1, namespace: '0x12' }), /namespace must be/);
  assert.equal(verifyEnvelopeForm(domain, { message: 'm' }).proposalIdMatches, false, 'a malformed form verifies as false, never throws');
});

test('envelope domain: parsed from /v1/blockchain/config and fetched with the validator token', async () => {
  const salt = `0x${'ab'.repeat(32)}`;
  assert.deepEqual(parseEnvelopeDomain({ envelopeDomain: { name: 'Oak Chain', salt: salt.slice(2).toUpperCase(), version: '1' } }), { name: 'Oak Chain', salt, version: '1' });
  assert.deepEqual(parseEnvelopeDomain({ data: { envelopeDomain: { chainId: '11155111', name: 'Oak Chain', salt, version: '1' } } }),
    { chainId: 11155111, name: 'Oak Chain', salt, version: '1' });
  assert.equal(parseEnvelopeDomain({ paymentMode: 'mock' }), null);
  assert.throws(() => parseEnvelopeDomain({ envelopeDomain: { name: 'Oak Chain', salt: '0x12', version: '1' } }), /salt must be 32 bytes/);

  // Fake fetch only (no socket is opened); the port is deliberately outside every local cluster's range.
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ auth: init.headers.Authorization, url });
    return new Response(JSON.stringify({ envelopeDomain: { name: 'Oak Chain', salt, version: '1' } }), { status: 200 });
  };
  assert.deepEqual(await fetchEnvelopeDomain('http://127.0.0.1:1/', { authToken: 'tok', fetchImpl }), { name: 'Oak Chain', salt, version: '1' });
  assert.deepEqual(seen, [{ auth: 'tok', url: 'http://127.0.0.1:1/v1/blockchain/config' }]);
  await assert.rejects(fetchEnvelopeDomain('http://127.0.0.1:1', { authToken: '', fetchImpl: async () => new Response('{}', { status: 200 }) }), /publishes no envelopeDomain/);
  await assert.rejects(fetchEnvelopeDomain('http://127.0.0.1:1', { authToken: '', fetchImpl: async () => new Response('{}', { status: 401 }) }), /http 401/);
});
