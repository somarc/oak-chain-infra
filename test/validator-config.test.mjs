// The validator configuration writer (src/validator-config.mjs): PIDs, property names and types against a real
// /v1/config response (fixtures/v1-config.json), credentials only as references, stale-file cleanup and the
// refusal of validator -D options. Everything runs in temporary directories.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PIDS, buildValidatorConfig, configFileText, main, migrateRecordedJavaOpts, validatorJavaOptProblems, validatorJavaPropertyAdvice,
  writeValidatorConfig,
} from '../src/validator-config.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const schema = JSON.parse(await readFile(path.join(repoRoot, 'fixtures/v1-config.json'), 'utf8'));
const types = new Map(schema.pids.flatMap(({ attributes, pid }) => attributes.map(({ id, type }) => [`${pid}|${id}`, type])));

const LAUNCHER = {
  'base-port': '9000', hostnames: 'localhost,localhost,localhost', 'node-id': '1', peers: 'http://localhost:8090,http://localhost:8094',
  'self-url': 'http://localhost:8092', 'socket-receive-buffer': '1048576', 'socket-send-buffer': '1048576',
  'wallet-keystore': '/tmp/root/validator-1/validator-keystore.properties',
};
// Every variable the writer reads, with a valid value; credentials hold sentinels that must never reach a file.
const SECRETS = {
  OAK_BLOB_AWS_ACCESS_KEY_ID: 'SENTINEL-ACCESS-KEY', OAK_BLOB_AWS_SECRET_ACCESS_KEY: 'SENTINEL-SECRET-KEY',
  OAK_BLOB_AZURE_CONNECTION_STRING: 'SENTINEL-AZURE', OAK_BLOB_URL_KEYS: 'SENTINEL-URL-KEYS',
  OAK_BLOCKCHAIN_RPC_URL: 'https://rpc.example/v3/SENTINEL-RPC', OAK_FEDERATION_RPC_URL: 'https://rpc.example/SENTINEL-FED-RPC',
  OAK_SEGMENT_AZURE_CONNECTION_STRING: 'SENTINEL-SEGMENT', OAK_VALIDATOR_AUTH_TOKEN: 'SENTINEL-TOKEN',
  VALIDATOR_WALLET_PASSPHRASE: 'SENTINEL-PASSPHRASE',
};
const FULL_ENV = {
  ...SECRETS,
  OAK_BLOB_AWS_BUCKET: 'bucket', OAK_BLOB_AWS_ENDPOINT: 'https://r2.example', OAK_BLOB_AWS_REGION: 'auto', OAK_BLOB_AZURE_CONTAINER: 'c',
  OAK_BLOB_BACKEND: 'aws', OAK_BLOB_FILE_PATH: '/tmp/blobs', OAK_BLOB_URL_CLOCK_SKEW_SECONDS: '30', OAK_BLOB_URL_MAX_TTL_SECONDS: '600',
  OAK_BLOB_URL_REQUIRED: 'true', OAK_BLOB_URL_TTL_SECONDS: '120', OAK_BLOCKCHAIN_CONTRACT_ADDRESS: '0xabc', OAK_BLOCKCHAIN_CONTRACT_CODEHASH: '0xdef',
  OAK_BLOCKCHAIN_GAS_PRICE_GWEI: '4', OAK_BLOCKCHAIN_GAS_WRITE_EXPRESS: '2', OAK_BLOCKCHAIN_GAS_WRITE_PRIORITY: '3', OAK_BLOCKCHAIN_GAS_WRITE_STANDARD: '1',
  OAK_BLOCKCHAIN_MODE: 'sepolia', OAK_CLUSTER_ENV: 'test', OAK_CLUSTER_MAX_CONCURRENT_SESSIONS: '32', OAK_CLUSTER_SESSION_TIMEOUT_SECONDS: '30',
  OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS: '30000', OAK_CONSENSUS_INGRESS_AUTH: 'ml-dsa-65', OAK_CONSENSUS_MAX_PENDING_MESSAGES: '10000',
  OAK_CONSENSUS_VERIFY_SIGNATURES_ON_APPLY: 'TRUE', OAK_FEDERATION_CHAIN_ID: '31337', OAK_FEDERATION_DIRECTORY_FILE: '/tmp/fed/directory.json',
  OAK_FEDERATION_ENTERPRISE_ID: '0xa1', OAK_FEDERATION_MODE: 'mock', OAK_FEDERATION_POLL_MS: '2000', OAK_FEDERATION_REGISTRY: 'static',
  OAK_FEDERATION_REGISTRY_CODEHASH: '0x1', OAK_GC_BINARY_DELETE_DELAY_MS: '30000', OAK_GC_BINARY_ENABLED: 'true', OAK_GC_BINARY_GRACE_MS: '60000',
  OAK_GC_BINARY_INTERVAL_MS: '60000', OAK_GC_ENABLED: 'true', OAK_GC_ESTIMATION_SIZE_DELTA_BYTES: '0', OAK_GC_FORCE_TIMEOUT_SECONDS: '0',
  OAK_GC_FULL_INTERVAL_MS: '120000', OAK_GC_MEMORY_THRESHOLD_PERCENT: '15', OAK_GC_RETAINED_GENERATIONS: '2', OAK_GC_TAIL_INTERVAL_MS: '60000',
  OAK_HEALTH_PEER_PROBE_MODE: 'http', OAK_PROPOSAL_BATCH_MAX: '25', OAK_PROPOSAL_FINALIZATION_CHUNK_DELAY_MS: '0',
  OAK_PROPOSAL_FINALIZATION_CHUNK_SIZE: '25', OAK_PROPOSAL_PERSISTENCE_DIR: '/tmp/queue', OAK_PROPOSAL_PERSISTENCE_ENABLED: 'true',
  OAK_PROPOSAL_PERSISTENCE_FLUSH_BATCH: '500', OAK_PROPOSAL_PERSISTENCE_FLUSH_MS: '1000', OAK_RATE_LIMIT_BURST_SIZE: '20',
  OAK_RATE_LIMIT_ENABLED: 'false', OAK_RATE_LIMIT_GLOBAL_RPS: '100', OAK_RATE_LIMIT_REQUESTS_PER_SECOND: '10', OAK_RATE_LIMIT_WRITE_RPS: '5',
  OAK_SEGMENT_AWS_BUCKET: 'seg', OAK_SEGMENT_AWS_DYNAMODB_TABLE: 'locks', OAK_SEGMENT_AWS_ENDPOINT: 'https://s3.example', OAK_SEGMENT_AWS_REGION: 'eu-west-1',
  OAK_SEGMENT_AZURE_CONTAINER: 'segc', OAK_SEGMENT_AZURE_ROOT_PREFIX: 'segments', OAK_SEGMENT_BACKEND: 'azure',
  OAK_SHARDING_LOCAL_PREFIXES: '00-7f', OAK_SHARDING_REMOTE_ROUTES: '80-ff=http://127.0.0.1:8190;ab-ff=http://127.0.0.1:8290',
  OAK_SHARDING_REMOTE_TOKEN: 'validator', OAK_FEDERATION_MOUNT_TOKEN: 'validator',
  OAK_VALIDATOR_AUTH_REQUIRED: 'true',
  OAK_CLUSTER_SNAPSHOT_ENTRY_INTERVAL: '20', OAK_CLUSTER_SNAPSHOT_INTERVAL_MS: '60000', OAK_FILESTORE_FLUSH_INTERVAL_MS: '2000',
  OAK_PROPOSAL_HARD_MAX_PENDING: '128', OAK_PROPOSAL_PAYLOAD_SPILL_MAX_BYTES: '67108864',
};

function typeOk(value, type) {
  if (type === 'Boolean') return typeof value === 'boolean';
  if (type === 'Integer' || type === 'Long') return Number.isInteger(value);
  if (type === 'String[]') return Array.isArray(value) && value.every((item) => typeof item === 'string');
  return typeof value === 'string';
}

test('every PID and property the writer emits exists in /v1/config with the type it declares', () => {
  const config = buildValidatorConfig(LAUNCHER, FULL_ENV);
  const emitted = Object.entries(config).flatMap(([pid, props]) => Object.entries(props).map(([id, value]) => [pid, id, value]));
  assert.ok(emitted.length > 70, `the full environment sets most properties (${emitted.length})`);
  for (const [pid, id, value] of emitted) {
    const type = types.get(`${pid}|${id}`);
    assert.ok(type, `${pid} has a property ${id}`);
    assert.ok(typeOk(value, type), `${pid} ${id}=${JSON.stringify(value)} is a ${type}`);
  }
  assert.ok(Object.values(PIDS).every((pid) => schema.pids.some((entry) => entry.pid === pid)), 'every PID constant is a real PID');
  const aeron = config[PIDS.aeron];
  assert.deepEqual(aeron.hostnames, ['localhost', 'localhost', 'localhost']);
  assert.deepEqual(aeron.peerUrls, ['http://localhost:8090', 'http://localhost:8094']);
  assert.equal(aeron.nodeId, 1);
  assert.equal(aeron.enabled, true);
  assert.equal(aeron.ingressAuth, 'ml-dsa-65');
  assert.equal(config[PIDS.nodeRuntime]['verify.signatures.on.apply'], true, 'booleans are case-insensitive');
  assert.deepEqual(config[PIDS.sharding], {
    enabled: true, 'local.prefixes': '00-7f', 'remote.routes': FULL_ENV.OAK_SHARDING_REMOTE_ROUTES, 'remote.token': '$[env:OAK_VALIDATOR_AUTH_TOKEN]',
  });
  assert.equal(config[PIDS.gc]['tail.interval.ms'], 60000);
  assert.equal(config[PIDS.binaryGc]['delete.delay.ms'], 30000);
  assert.equal(config[PIDS.federation]['directory.file'], '/tmp/fed/directory.json');
  assert.equal(config[PIDS.federation]['mount.token'], '$[env:OAK_VALIDATOR_AUTH_TOKEN]', 'a reference, never the value');
  assert.equal(config[PIDS.queue]['max.message.batch'], 25);
  assert.equal(config[PIDS.queue]['verifier.threads'], 1, 'the queue values the launchers always wrote');
  assert.equal(config[PIDS.rateLimiter].enabled, false);
});

test('credentials are written only as $[env:…] references', () => {
  const config = buildValidatorConfig(LAUNCHER, FULL_ENV);
  const text = Object.values(config).map(configFileText).join('');
  for (const [name, value] of Object.entries(SECRETS)) {
    assert.ok(!text.includes(value), `${name}'s value is never written`);
  }
  assert.equal(config[PIDS.tokenAuth]['auth.token'], '$[env:OAK_VALIDATOR_AUTH_TOKEN]');
  assert.equal(config[PIDS.nodeRuntime]['wallet.passphrase'], '$[env:VALIDATOR_WALLET_PASSPHRASE;default=]');
  assert.equal(config[PIDS.storage]['blob.aws.access.key.id'], '$[env:OAK_BLOB_AWS_ACCESS_KEY_ID;default=]');
  assert.equal(config[PIDS.storage]['blob.aws.secret.access.key'], '$[env:OAK_BLOB_AWS_SECRET_ACCESS_KEY;default=]');
  assert.equal(config[PIDS.storage]['segment.azure.connection.string'], '$[env:OAK_SEGMENT_AZURE_CONNECTION_STRING]');
  assert.equal(config[PIDS.blobUrl].keys, '$[env:OAK_BLOB_URL_KEYS]');
  assert.equal(config[PIDS.blockchain]['rpc.url'], '$[env:OAK_BLOCKCHAIN_RPC_URL]', 'an RPC URL may carry an API key');
  assert.equal(config[PIDS.federation]['rpc.url'], '$[env:OAK_FEDERATION_RPC_URL]');
  assert.equal(config[PIDS.storage]['blob.azure.connection.string'], undefined, 'only the chosen blob backend\'s credentials');

  const azure = buildValidatorConfig({}, { OAK_BLOB_AZURE_CONTAINER: 'c', OAK_BLOB_BACKEND: 'azure' });
  assert.equal(azure[PIDS.storage]['blob.azure.connection.string'], '$[env:OAK_BLOB_AZURE_CONNECTION_STRING]', 'required by its backend');
  assert.equal(azure[PIDS.storage]['blob.aws.access.key.id'], undefined);
  const bare = buildValidatorConfig({}, { OAK_BLOB_BACKEND: 'file', OAK_BLOB_FILE_PATH: '/tmp/b' });
  assert.equal(bare[PIDS.tokenAuth], undefined, 'no token variable, no reference');
  assert.deepEqual(bare[PIDS.storage], { 'blob.backend': 'file', 'blob.file.path': '/tmp/b' });
});

test('unset or empty variables keep the defaults; bad values are refused with their name', () => {
  const config = buildValidatorConfig({}, { OAK_CLUSTER_MAX_CONCURRENT_SESSIONS: '0', OAK_GC_ENABLED: '', OAK_SHARDING_REMOTE_ROUTES: '' });
  assert.deepEqual(Object.keys(config).sort(), [PIDS.aeron, PIDS.nodeRuntime, PIDS.queue].sort());
  assert.deepEqual(config[PIDS.aeron], { enabled: true }, 'a non-positive session limit means the validator default');
  assert.throws(() => buildValidatorConfig({}, { OAK_GC_ENABLED: 'yes' }), /OAK_GC_ENABLED must be true or false, not 'yes'/);
  assert.throws(() => buildValidatorConfig({}, { OAK_GC_TAIL_INTERVAL_MS: '1m' }), /OAK_GC_TAIL_INTERVAL_MS must be a whole number/);
  assert.throws(() => buildValidatorConfig({ 'node-id': 'x' }, {}), /--node-id must be a whole number/);
  assert.throws(() => buildValidatorConfig({}, { OAK_CONSENSUS_INGRESS_AUTH: 'on' }), /OAK_CONSENSUS_INGRESS_AUTH must be off or ml-dsa-65, not 'on'/);
  assert.throws(() => buildValidatorConfig({}, { OAK_CLUSTER_SESSION_TIMEOUT_MINUTES: '5' }), /set OAK_CLUSTER_SESSION_TIMEOUT_SECONDS instead/);
  assert.throws(() => buildValidatorConfig({}, { OAK_FEDERATION_MOUNT_TOKEN: 'SENTINEL-TOKEN' }), /OAK_FEDERATION_MOUNT_TOKEN must be 'validator'/);
  assert.throws(() => buildValidatorConfig({}, { OAK_SHARDING_REMOTE_TOKEN: 'SENTINEL-TOKEN' }), /OAK_SHARDING_REMOTE_TOKEN must be 'validator'/,
    'a token value is refused (and never written): only the shared validator token is sent');
  assert.equal(buildValidatorConfig({}, { OAK_SHARDING_REMOTE_ROUTES: '00-7f=http://x' })[PIDS.sharding].enabled, undefined,
    'sharding is enabled by local prefixes only');
});

test('the writer replaces the directory\'s cfg files with one sorted, pretty-printed <PID>.cfg.json per PID', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-validator-config-'));
  try {
    const legacy = `${PIDS.queue.replace('TuningConfig', 'TuningService')}.cfg`;
    await writeFile(path.join(dir, legacy), 'max_message_batch=25\n');
    await writeFile(path.join(dir, `${PIDS.tls}.cfg.json`), '{ "enabled": true }\n');
    await writeFile(path.join(dir, 'notes.txt'), 'kept\n');
    await mkdir(path.join(dir, 'sub.cfg.json'));
    const config = { [PIDS.aeron]: { selfUrl: 'http://x', basePort: 9000, enabled: true }, [PIDS.gc]: {} };
    const written = writeValidatorConfig(dir, config);
    assert.deepEqual(written, [path.join(dir, `${PIDS.aeron}.cfg.json`)], 'a PID without properties gets no file');
    assert.deepEqual((await readdir(dir)).sort(), [`${PIDS.aeron}.cfg.json`, 'notes.txt', 'sub.cfg.json'].sort(),
      'stale .cfg and .cfg.json files are gone; other files and directories stay');
    assert.equal(await readFile(written[0], 'utf8'), '{\n  "basePort": 9000,\n  "enabled": true,\n  "selfUrl": "http://x"\n}\n');
    assert.deepEqual(JSON.parse(await readFile(written[0], 'utf8')), config[PIDS.aeron]);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('validator -D options are refused with the variable to use; JVM and library options pass', () => {
  const advice = (key) => validatorJavaPropertyAdvice(key);
  assert.equal(advice('oak.sharding.local.prefixes'), 'export OAK_SHARDING_LOCAL_PREFIXES instead');
  assert.equal(advice('oak.sharding.enabled'), 'export OAK_SHARDING_LOCAL_PREFIXES instead');
  assert.equal(advice('oak.sharding.remote.routes'), 'export OAK_SHARDING_REMOTE_ROUTES instead');
  assert.equal(advice('oak.federation.enterpriseId'), 'export OAK_FEDERATION_ENTERPRISE_ID instead');
  assert.equal(advice('oak.federation.directoryFile'), 'export OAK_FEDERATION_DIRECTORY_FILE instead');
  assert.equal(advice('oak.federation.pollMs'), 'export OAK_FEDERATION_POLL_MS instead');
  assert.equal(advice('oak.gc.tail.interval.ms'), 'export OAK_GC_TAIL_INTERVAL_MS instead');
  assert.equal(advice('oak.gc.binary.delete.delay.ms'), 'export OAK_GC_BINARY_DELETE_DELAY_MS instead');
  assert.equal(advice('oak.consensus.ingressAuth'), 'export OAK_CONSENSUS_INGRESS_AUTH instead');
  assert.equal(advice('rate.limit.write.rps'), 'export OAK_RATE_LIMIT_WRITE_RPS instead');
  assert.equal(advice('oak.cluster.environment'), 'export OAK_CLUSTER_ENV instead');
  assert.equal(advice('oak.blob.aws.access-key-id'), 'export OAK_BLOB_AWS_ACCESS_KEY_ID instead');
  assert.equal(advice('validator.wallet.passphrase'), 'export VALIDATOR_WALLET_PASSPHRASE instead');
  assert.equal(advice('consensus.peers'), 'set by the launcher; drop it');
  assert.equal(advice('aeron.cluster.nodeId'), 'set by the launcher; drop it');
  assert.equal(advice('aeron.dir.name'), 'gone; drop it');
  assert.equal(advice('oak.cluster.session.timeout.minutes'), 'gone; export OAK_CLUSTER_SESSION_TIMEOUT_SECONDS instead');
  assert.match(advice('tls.enabled'), /no launcher variable/);
  assert.match(advice('oak.filestore.flush.ms'), /no launcher variable/);
  for (const key of ['oak.gc.backoff', 'oak.blob.fileCache.size', 'oak.segment.aws.lock.timeout', 'oak.segment.azure.lock.x', 'aeron.dir',
    'aeron.rcv.initial.window.length', 'aeron.socket.so_sndbuf', 'oak.log.dir', 'logback.configurationFile', 'java.io.tmpdir', 'oak.segment.cache']) {
    assert.equal(advice(key), null, `${key} stays a JVM option`);
  }
  const problems = validatorJavaOptProblems('-Xmx2g -Doak.gc.backoff=0 -Doak.sharding.local.prefixes=00-7f -Daeron.dir=/x -Dtls.keystore.password=SENTINEL -agentlib:jdwp=x');
  assert.deepEqual(problems.map((p) => p.option), ['-Doak.sharding.local.prefixes', '-Dtls.keystore.password']);
  assert.ok(!JSON.stringify(problems).includes('SENTINEL'), 'values are never returned');
  assert.deepEqual(validatorJavaOptProblems(''), []);
});

test('a launch record\'s -D validator settings move to their variables when the value means the same there', () => {
  assert.deepEqual(migrateRecordedJavaOpts('-Doak.consensus.ingressAuth=ml-dsa-65'),
    { env: { OAK_CONSENSUS_INGRESS_AUTH: 'ml-dsa-65' }, javaOpts: '' });
  const sharded = '-Doak.sharding.enabled=true -Doak.sharding.local.prefixes=00-55 '
    + '-Doak.sharding.remote.routes=56-aa=http://127.0.0.1:8190;ab-ff=http://127.0.0.1:8290 -Doak.gc.backoff=0 -Xmx1g';
  assert.deepEqual(migrateRecordedJavaOpts(sharded), {
    env: { OAK_SHARDING_LOCAL_PREFIXES: '00-55', OAK_SHARDING_REMOTE_ROUTES: '56-aa=http://127.0.0.1:8190;ab-ff=http://127.0.0.1:8290' },
    javaOpts: '-Doak.gc.backoff=0 -Xmx1g',
  }, 'local prefixes turn sharding on; JVM and library options stay');
  assert.deepEqual(migrateRecordedJavaOpts('-Doak.federation.enterpriseId=acme -Doak.gc.binary.grace.ms=60000').env,
    { OAK_FEDERATION_ENTERPRISE_ID: 'acme', OAK_GC_BINARY_GRACE_MS: '60000' });
  for (const kept of ['-Doak.sharding.enabled=true', '-Doak.cluster.session.timeout.minutes=2', '-Dvalidator.wallet.passphrase=x',
    '-Dconsensus.peers=http://a', '-Dtls.enabled=true', '-Doak.consensus.ingressAuth']) {
    assert.deepEqual(migrateRecordedJavaOpts(kept), { env: {}, javaOpts: kept }, `${kept} is left for the launcher to refuse`);
  }
  assert.deepEqual(migrateRecordedJavaOpts(undefined), { env: {}, javaOpts: '' });
});

test('the CLI writes the directory, and refuses before touching it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-validator-config-cli-'));
  try {
    const cli = path.join(repoRoot, 'src/validator-config.mjs');
    const configDir = path.join(dir, 'validator-0/config');
    const run = (args, env = {}) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
    const ok = run(['write', configDir, '--node-id', '0', '--hostnames', 'localhost,localhost,localhost', '--java-opts', '-Xmx1g -Doak.gc.backoff=0'],
      { OAK_GC_TAIL_INTERVAL_MS: '60000', OAK_VALIDATOR_AUTH_TOKEN: 'SENTINEL-TOKEN' });
    assert.equal(ok.status, 0, ok.stderr);
    const files = (await readdir(configDir)).sort();
    assert.deepEqual(files, [PIDS.aeron, PIDS.nodeRuntime, PIDS.queue, PIDS.tokenAuth, PIDS.gc].map((pid) => `${pid}.cfg.json`).sort());
    const aeron = JSON.parse(await readFile(path.join(configDir, `${PIDS.aeron}.cfg.json`), 'utf8'));
    assert.deepEqual(aeron, { enabled: true, hostnames: ['localhost', 'localhost', 'localhost'], nodeId: 0 });
    for (const file of files) assert.ok(!(await readFile(path.join(configDir, file), 'utf8')).includes('SENTINEL'));

    const refused = run(['write', configDir, '--java-opts', '-Doak.sharding.local.prefixes=00-7f -Doak.gc.tail.interval.ms=1']);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /-Doak\.sharding\.local\.prefixes: export OAK_SHARDING_LOCAL_PREFIXES instead/);
    assert.match(refused.stderr, /-Doak\.gc\.tail\.interval\.ms: export OAK_GC_TAIL_INTERVAL_MS instead/);
    assert.deepEqual((await readdir(configDir)).sort(), files, 'a refusal leaves the previous files');
    const bad = run(['write', configDir], { OAK_GC_ENABLED: 'maybe' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /OAK_GC_ENABLED must be true or false/);
    assert.deepEqual((await readdir(configDir)).sort(), files);

    assert.equal(run(['check-java-opts', '-Xmx1g -Doak.gc.backoff=0']).status, 0);
    // Reached through a symlink (as under macOS /var -> /private/var), the script still runs instead of exiting 0 silently.
    await symlink(path.join(repoRoot, 'src'), path.join(dir, 'linked-src'));
    const linked = spawnSync(process.execPath, [path.join(dir, 'linked-src/validator-config.mjs'), 'check-java-opts', '-Doak.gc.enabled=false'],
      { encoding: 'utf8' });
    assert.equal(linked.status, 1, linked.stderr);
    assert.match(linked.stderr, /export OAK_GC_ENABLED instead/);
    const check = run(['check-java-opts', '-Doak.federation.mode=mock']);
    assert.equal(check.status, 1);
    assert.match(check.stderr, /export OAK_FEDERATION_MODE instead/);
    const lines = [];
    assert.equal(main(['write', configDir, '--bogus', '1'], {}, (line) => lines.push(line)), 1);
    assert.match(lines.join('\n'), /unknown or incomplete option --bogus/);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
