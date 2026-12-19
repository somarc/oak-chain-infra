// Configuration files of a local oak-segment-consensus validator.
//
// The validator reads every setting from <PID>.cfg.json files in its --config directory (one JSON object
// per PID; PID = the fully qualified name of the configuration interface) and none from -D options or its
// own environment. The launchers (modes/*/validators/debug/run-validator-node.sh) call this module to
// write that directory from the values they compute (membership, ports, buffers) plus named environment
// variables (the table below). Credentials never go into a file: they are written as $[env:NAME]
// references, which the validator resolves from the environment it inherits.
//
//   node src/validator-config.mjs write <dir> [--node-id N] [--hostnames a,b] [--base-port P] [--self-url U]
//        [--peers u1,u2] [--socket-send-buffer B] [--socket-receive-buffer B] [--wallet-keystore PATH]
//        [--java-opts "$EXTRA_JAVA_OPTS"]
//   node src/validator-config.mjs check-java-opts "$EXTRA_JAVA_OPTS"
//
// `write` replaces the directory's *.cfg.json (and stale *.cfg) files. Both commands refuse JVM options
// that still carry a validator setting, naming the variable to use instead. Exit 1 on any refusal.

import { mkdirSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PREFIX = 'org.apache.jackrabbit.oak.segment.';
export const PIDS = Object.freeze({
  aeron: `${PREFIX}consensus.aeron.AeronClusterConfig`,
  binaryGc: `${PREFIX}consensus.binarygc.BinaryGcTuningConfig`,
  blobUrl: `${PREFIX}http.server.binary.BlobUrlTuningConfig`,
  blockchain: `${PREFIX}consensus.config.BlockchainConfigTuningConfig`,
  federation: `${PREFIX}consensus.federation.FederationTuningConfig`,
  fileStoreFlush: `${PREFIX}consensus.config.FileStoreFlushTuningConfig`,
  gc: `${PREFIX}consensus.gc.RevisionGcTuningConfig`,
  nodeRuntime: `${PREFIX}consensus.config.NodeRuntimeTuningConfig`,
  queue: `${PREFIX}consensus.queue.ProposalQueueTuningConfig`,
  rateLimiter: `${PREFIX}http.server.RateLimiterTuningConfig`,
  sharding: `${PREFIX}consensus.sharding.ShardingTuningConfig`,
  storage: `${PREFIX}consensus.config.StorageBackendTuningConfig`,
  tls: `${PREFIX}consensus.config.HttpTlsTuningConfig`,
  tokenAuth: `${PREFIX}consensus.config.TokenAuthTuningConfig`,
});
export const FILE_SUFFIX = '.cfg.json';

// Environment variable -> [PID, property, type]. Named as the validator's own variables were, where it had
// them. An unset or empty variable leaves the property at the validator's default.
const ENV_SETTINGS = [
  ['OAK_HEALTH_PEER_PROBE_MODE', PIDS.aeron, 'peerProbeMode', 'String'],
  ['OAK_CLUSTER_ENV', PIDS.aeron, 'clusterEnvironment', 'String'],
  ['OAK_CLUSTER_SESSION_TIMEOUT_SECONDS', PIDS.aeron, 'sessionTimeoutSeconds', 'Integer', { positive: true }],
  ['OAK_CLUSTER_MAX_CONCURRENT_SESSIONS', PIDS.aeron, 'maxConcurrentSessions', 'Integer', { positive: true }],
  ['OAK_CLUSTER_SNAPSHOT_INTERVAL_MS', PIDS.aeron, 'snapshotIntervalMs', 'Long'],
  ['OAK_CLUSTER_SNAPSHOT_ENTRY_INTERVAL', PIDS.aeron, 'snapshotEntryInterval', 'Long'],
  ['OAK_FILESTORE_FLUSH_INTERVAL_MS', PIDS.fileStoreFlush, 'flush.interval.ms', 'Long'],
  ['OAK_CONSENSUS_INGRESS_AUTH', PIDS.aeron, 'ingressAuth', 'String', { values: ['off', 'ml-dsa-65'] }],
  ['OAK_CONSENSUS_VERIFY_SIGNATURES_ON_APPLY', PIDS.nodeRuntime, 'verify.signatures.on.apply', 'Boolean'],
  ['OAK_VALIDATOR_AUTH_TOKEN', PIDS.tokenAuth, 'auth.token', 'String', { secret: true }],
  ['OAK_VALIDATOR_AUTH_REQUIRED', PIDS.tokenAuth, 'auth.required', 'Boolean'],
  ['OAK_RATE_LIMIT_ENABLED', PIDS.rateLimiter, 'enabled', 'Boolean'],
  ['OAK_RATE_LIMIT_REQUESTS_PER_SECOND', PIDS.rateLimiter, 'requests.per.second', 'Integer'],
  ['OAK_RATE_LIMIT_BURST_SIZE', PIDS.rateLimiter, 'burst.size', 'Integer'],
  ['OAK_RATE_LIMIT_GLOBAL_RPS', PIDS.rateLimiter, 'global.rps', 'Integer'],
  ['OAK_RATE_LIMIT_WRITE_RPS', PIDS.rateLimiter, 'write.rps', 'Integer'],
  ['OAK_PROPOSAL_BATCH_MAX', PIDS.queue, 'max.message.batch', 'Integer'],
  ['OAK_PROPOSAL_FINALIZATION_CHUNK_SIZE', PIDS.queue, 'finalization.chunk.size', 'Integer'],
  ['OAK_PROPOSAL_FINALIZATION_CHUNK_DELAY_MS', PIDS.queue, 'finalization.chunk.delay.ms', 'Long'],
  ['OAK_PROPOSAL_PERSISTENCE_ENABLED', PIDS.queue, 'persistence.enabled', 'Boolean'],
  ['OAK_PROPOSAL_PERSISTENCE_FLUSH_MS', PIDS.queue, 'persistence.flush.interval.ms', 'Long'],
  ['OAK_PROPOSAL_PERSISTENCE_FLUSH_BATCH', PIDS.queue, 'persistence.flush.batch', 'Integer'],
  ['OAK_PROPOSAL_PERSISTENCE_DIR', PIDS.queue, 'persistence.dir', 'String'],
  ['OAK_CONSENSUS_MAX_PENDING_MESSAGES', PIDS.queue, 'max.pending.messages', 'Long'],
  ['OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS', PIDS.queue, 'backpressure.timeout.ms', 'Long'],
  ['OAK_PROPOSAL_HARD_MAX_PENDING', PIDS.queue, 'hard.max.pending.proposals', 'Long'],
  ['OAK_PROPOSAL_PAYLOAD_SPILL_MAX_BYTES', PIDS.queue, 'payload.spill.max.bytes', 'Long'],
  ['OAK_ADMISSION_ENVELOPE', PIDS.queue, 'admission.envelope', 'String', { values: ['both', 'required'] }],
  ['OAK_BLOCKCHAIN_MODE', PIDS.blockchain, 'mode', 'String'],
  ['OAK_BLOCKCHAIN_CONTRACT_ADDRESS', PIDS.blockchain, 'contract.address', 'String'],
  // An RPC URL often carries an API key: referenced, never written.
  ['OAK_BLOCKCHAIN_RPC_URL', PIDS.blockchain, 'rpc.url', 'String', { secret: true }],
  ['OAK_BLOCKCHAIN_CONTRACT_CODEHASH', PIDS.blockchain, 'contract.codehash', 'String'],
  ['OAK_BLOCKCHAIN_GAS_PRICE_GWEI', PIDS.blockchain, 'gas.price.gwei', 'Long'],
  ['OAK_BLOCKCHAIN_GAS_WRITE_STANDARD', PIDS.blockchain, 'gas.write.standard', 'Long'],
  ['OAK_BLOCKCHAIN_GAS_WRITE_EXPRESS', PIDS.blockchain, 'gas.write.express', 'Long'],
  ['OAK_BLOCKCHAIN_GAS_WRITE_PRIORITY', PIDS.blockchain, 'gas.write.priority', 'Long'],
  ['OAK_SEGMENT_BACKEND', PIDS.storage, 'segment.backend', 'String'],
  ['OAK_SEGMENT_AZURE_CONTAINER', PIDS.storage, 'segment.azure.container', 'String'],
  ['OAK_SEGMENT_AZURE_ROOT_PREFIX', PIDS.storage, 'segment.azure.root.prefix', 'String'],
  ['OAK_SEGMENT_AWS_BUCKET', PIDS.storage, 'segment.aws.bucket', 'String'],
  ['OAK_SEGMENT_AWS_REGION', PIDS.storage, 'segment.aws.region', 'String'],
  ['OAK_SEGMENT_AWS_DYNAMODB_TABLE', PIDS.storage, 'segment.aws.dynamodb.table', 'String'],
  ['OAK_SEGMENT_AWS_ENDPOINT', PIDS.storage, 'segment.aws.endpoint', 'String'],
  ['OAK_BLOB_BACKEND', PIDS.storage, 'blob.backend', 'String'],
  ['OAK_BLOB_FILE_PATH', PIDS.storage, 'blob.file.path', 'String'],
  ['OAK_BLOB_AZURE_CONTAINER', PIDS.storage, 'blob.azure.container', 'String'],
  ['OAK_BLOB_AWS_BUCKET', PIDS.storage, 'blob.aws.bucket', 'String'],
  ['OAK_BLOB_AWS_REGION', PIDS.storage, 'blob.aws.region', 'String'],
  ['OAK_BLOB_AWS_ENDPOINT', PIDS.storage, 'blob.aws.endpoint', 'String'],
  ['OAK_BLOB_URL_KEYS', PIDS.blobUrl, 'keys', 'String', { secret: true }],
  ['OAK_BLOB_URL_TTL_SECONDS', PIDS.blobUrl, 'ttl.seconds', 'Long'],
  ['OAK_BLOB_URL_MAX_TTL_SECONDS', PIDS.blobUrl, 'max.ttl.seconds', 'Long'],
  ['OAK_BLOB_URL_CLOCK_SKEW_SECONDS', PIDS.blobUrl, 'clock.skew.seconds', 'Long'],
  ['OAK_BLOB_URL_REQUIRED', PIDS.blobUrl, 'required', 'Boolean'],
  ['OAK_GC_ENABLED', PIDS.gc, 'enabled', 'Boolean'],
  ['OAK_GC_TAIL_INTERVAL_MS', PIDS.gc, 'tail.interval.ms', 'Long'],
  ['OAK_GC_FULL_INTERVAL_MS', PIDS.gc, 'full.interval.ms', 'Long'],
  ['OAK_GC_RETAINED_GENERATIONS', PIDS.gc, 'retained.generations', 'Integer'],
  ['OAK_GC_FORCE_TIMEOUT_SECONDS', PIDS.gc, 'force.timeout.seconds', 'Integer'],
  ['OAK_GC_ESTIMATION_SIZE_DELTA_BYTES', PIDS.gc, 'estimation.size.delta.bytes', 'Long'],
  ['OAK_GC_MEMORY_THRESHOLD_PERCENT', PIDS.gc, 'memory.threshold.percent', 'Integer'],
  ['OAK_GC_BINARY_ENABLED', PIDS.binaryGc, 'enabled', 'Boolean'],
  ['OAK_GC_BINARY_INTERVAL_MS', PIDS.binaryGc, 'interval.ms', 'Long'],
  ['OAK_GC_BINARY_GRACE_MS', PIDS.binaryGc, 'grace.ms', 'Long'],
  ['OAK_GC_BINARY_DELETE_DELAY_MS', PIDS.binaryGc, 'delete.delay.ms', 'Long'],
  ['OAK_SHARDING_LOCAL_PREFIXES', PIDS.sharding, 'local.prefixes', 'String'],
  ['OAK_SHARDING_REMOTE_ROUTES', PIDS.sharding, 'remote.routes', 'String'],
  ['OAK_FEDERATION_ENTERPRISE_ID', PIDS.federation, 'enterprise.id', 'String'],
  ['OAK_FEDERATION_MODE', PIDS.federation, 'mode', 'String'],
  ['OAK_FEDERATION_CHAIN_ID', PIDS.federation, 'chain.id', 'Long'],
  ['OAK_FEDERATION_REGISTRY', PIDS.federation, 'registry', 'String'],
  ['OAK_FEDERATION_RPC_URL', PIDS.federation, 'rpc.url', 'String', { secret: true }],
  ['OAK_FEDERATION_REGISTRY_CODEHASH', PIDS.federation, 'registry.codehash', 'String'],
  ['OAK_FEDERATION_DIRECTORY_FILE', PIDS.federation, 'directory.file', 'String'],
  ['OAK_FEDERATION_POLL_MS', PIDS.federation, 'poll.ms', 'Long'],
];
export const ENV_NAMES = Object.freeze([...ENV_SETTINGS.map(([name]) => name), 'VALIDATOR_WALLET_PASSPHRASE',
  'OAK_BLOB_AWS_ACCESS_KEY_ID', 'OAK_BLOB_AWS_SECRET_ACCESS_KEY', 'OAK_BLOB_AZURE_CONNECTION_STRING', 'OAK_SEGMENT_AZURE_CONNECTION_STRING']);

// Values the launchers compute: option -> [PID, property, type].
const LAUNCHER_OPTIONS = {
  'node-id': [PIDS.aeron, 'nodeId', 'Integer'],
  hostnames: [PIDS.aeron, 'hostnames', 'String[]'],
  'base-port': [PIDS.aeron, 'basePort', 'Integer'],
  'self-url': [PIDS.aeron, 'selfUrl', 'String'],
  peers: [PIDS.aeron, 'peerUrls', 'String[]'],
  'socket-send-buffer': [PIDS.aeron, 'socketSendBufferBytes', 'Integer'],
  'socket-receive-buffer': [PIDS.aeron, 'socketReceiveBufferBytes', 'Integer'],
  'wallet-keystore': [PIDS.nodeRuntime, 'wallet.keystore.path', 'String'],
};

// The proposal-queue values the launchers always wrote (the validator's defaults today).
const LAUNCHER_QUEUE_VALUES = {
  'backpressure.park.nanos': 1_000_000,
  'confirmation.timeout.ms': 300_000,
  'max.retry.count': 5,
  'processed.retention.ms': 600_000,
  'restore.timeout.ms': 300_000,
  'verifier.threads': 1,
};

export const envReference = (name, optional = false) => `$[env:${name}${optional ? ';default=' : ''}]`;

function convert(raw, type, label) {
  const text = String(raw).trim();
  if (type === 'Boolean') {
    if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
    throw new Error(`${label} must be true or false, not '${text}'`);
  }
  if (type === 'Integer' || type === 'Long') {
    const value = Number(text);
    if (/^-?\d+$/.test(text) && Number.isSafeInteger(value)) return value;
    throw new Error(`${label} must be a whole number, not '${text}'`);
  }
  if (type === 'String[]') return text.split(',').map((item) => item.trim()).filter(Boolean);
  return text;
}

/**
 * The validator's configuration as { <PID>: { <property>: value } }, from the launcher's own values
 * (LAUNCHER_OPTIONS keys, strings or numbers) and the environment. PIDs without a property are left out.
 * Throws, naming the variable or option, on a value of the wrong type.
 */
export function buildValidatorConfig(launcher = {}, env = {}) {
  const config = {};
  const set = (pid, property, value) => {
    config[pid] = { ...config[pid], [property]: value };
  };
  const given = (name) => (env[name] === undefined || String(env[name]).trim() === '' ? null : String(env[name]));

  if (given('OAK_CLUSTER_SESSION_TIMEOUT_MINUTES') !== null) {
    throw new Error('OAK_CLUSTER_SESSION_TIMEOUT_MINUTES is gone; set OAK_CLUSTER_SESSION_TIMEOUT_SECONDS instead');
  }

  set(PIDS.aeron, 'enabled', true);
  for (const [option, [pid, property, type]] of Object.entries(LAUNCHER_OPTIONS)) {
    const value = launcher[option];
    if (value === undefined || value === null || String(value).trim() === '') continue;
    set(pid, property, Array.isArray(value) ? value.map(String) : convert(value, type, `--${option}`));
  }
  for (const [property, value] of Object.entries(LAUNCHER_QUEUE_VALUES)) set(PIDS.queue, property, value);

  for (const [name, pid, property, type, { positive = false, secret = false, values } = {}] of ENV_SETTINGS) {
    const raw = given(name);
    if (raw === null) continue;
    if (secret) {
      set(pid, property, envReference(name));
      continue;
    }
    const value = convert(raw, type, name);
    if (values && !values.includes(value)) throw new Error(`${name} must be ${values.join(' or ')}, not '${value}'`);
    if (positive && value <= 0) continue;
    set(pid, property, value);
  }

  if (given('OAK_SHARDING_LOCAL_PREFIXES') !== null) set(PIDS.sharding, 'enabled', true);
  // Shard and federation mounts read other clusters' routes, which answer 401 without a validator token. The clusters on
  // one host share one token (lifecycle/lib/validator-auth.sh): the value 'validator' sends it, as a reference. Opt-in:
  // a jar without these properties (jackrabbit-oak before c02304f182 / 044586cf58) refuses them.
  for (const [name, pid, property] of [['OAK_SHARDING_REMOTE_TOKEN', PIDS.sharding, 'remote.token'], ['OAK_FEDERATION_MOUNT_TOKEN', PIDS.federation, 'mount.token']]) {
    const token = given(name);
    if (token === null) continue;
    if (token !== 'validator') throw new Error(`${name} must be 'validator' (send the shared validator token), not '${token}'`);
    set(pid, property, envReference('OAK_VALIDATOR_AUTH_TOKEN'));
  }
  // Credentials, as references only. The passphrase and the AWS key pair are optional (no passphrase: an
  // unsealed keystore; no key pair: the AWS SDK default chain); a connection string is required by its backend.
  set(PIDS.nodeRuntime, 'wallet.passphrase', envReference('VALIDATOR_WALLET_PASSPHRASE', true));
  const blobBackend = given('OAK_BLOB_BACKEND');
  if (blobBackend === 'aws') {
    set(PIDS.storage, 'blob.aws.access.key.id', envReference('OAK_BLOB_AWS_ACCESS_KEY_ID', true));
    set(PIDS.storage, 'blob.aws.secret.access.key', envReference('OAK_BLOB_AWS_SECRET_ACCESS_KEY', true));
  }
  if (blobBackend === 'azure') set(PIDS.storage, 'blob.azure.connection.string', envReference('OAK_BLOB_AZURE_CONNECTION_STRING'));
  if (given('OAK_SEGMENT_BACKEND') === 'azure') {
    set(PIDS.storage, 'segment.azure.connection.string', envReference('OAK_SEGMENT_AZURE_CONNECTION_STRING'));
  }
  return config;
}

const sorted = (object) => Object.fromEntries(Object.keys(object).sort().map((key) => [key, object[key]]));

/** The JSON text of one PID's file: pretty-printed, keys sorted. */
export const configFileText = (properties) => `${JSON.stringify(sorted(properties), null, 2)}\n`;

/**
 * Replace DIR's configuration: delete its *.cfg.json and *.cfg files, then write one <PID>.cfg.json per PID.
 * Other files are kept. Returns the paths written.
 */
export function writeValidatorConfig(dir, config) {
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    if ((name.endsWith(FILE_SUFFIX) || name.endsWith('.cfg')) && statSync(file).isFile()) unlinkSync(file);
  }
  const written = [];
  for (const pid of Object.keys(config).sort()) {
    if (Object.keys(config[pid]).length === 0) continue;
    const file = path.join(dir, `${pid}${FILE_SUFFIX}`);
    writeFileSync(file, configFileText(config[pid]));
    written.push(file);
  }
  return written;
}

// Validator settings that are no longer read from -D options. Mirrors REMOVED_PROPERTIES and
// LIBRARY_PROPERTIES of oak-segment-consensus ValidatorConfiguration: a name ending in '.' is a prefix.
const REMOVED_JAVA_PROPERTIES = ['consensus.', 'aeron.cluster.nodeId', 'aeron.cluster.hostnames', 'aeron.cluster.basePort',
  'aeron.dir.name', 'http.port', 'http.bind.host', 'tls.', 'rate.limit.', 'wallet.keystore.path', 'validator.wallet.passphrase',
  'oak.validator.auth.', 'oak.consensus.', 'oak.blockchain.', 'oak.proposal.', 'oak.cluster.', 'oak.aeron.', 'oak.health.',
  'oak.http.', 'oak.dashboard.', 'oak.filestore.flush.', 'oak.gc.', 'oak.blob.', 'oak.segment.backend', 'oak.segment.aws.',
  'oak.segment.azure.', 'oak.sharding.', 'oak.federation.'];
const LIBRARY_JAVA_PROPERTIES = ['oak.gc.backoff', 'oak.blob.fileCache.', 'oak.segment.aws.lock.', 'oak.segment.azure.lock.'];
const LAUNCHER_JAVA_PROPERTIES = ['consensus.enabled', 'consensus.self.url', 'consensus.peers', 'aeron.cluster.nodeId',
  'aeron.cluster.hostnames', 'aeron.cluster.basePort', 'wallet.keystore.path'];
const GONE_JAVA_PROPERTIES = ['consensus.mode', 'aeron.dir.name', 'oak.cluster.session.timeout.minutes'];
const ENV_FOR_JAVA_PROPERTY = {
  'oak.cluster.environment': 'OAK_CLUSTER_ENV',
  'oak.cluster.session.timeout.minutes': 'OAK_CLUSTER_SESSION_TIMEOUT_SECONDS',
  'oak.sharding.enabled': 'OAK_SHARDING_LOCAL_PREFIXES',
  'validator.wallet.passphrase': 'VALIDATOR_WALLET_PASSPHRASE',
};

const matches = (names, key) => names.some((name) => (name.endsWith('.') ? key.startsWith(name) : key === name));
const variableFor = (key) => ENV_FOR_JAVA_PROPERTY[key]
  ?? `OAK_${key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[.-]/g, '_').toUpperCase()}`.replace(/^OAK_OAK_/, 'OAK_');
// Settings whose variable takes another value than the old -D option did, or a credential.
const NOT_SAME_VALUE = ['oak.sharding.enabled', 'oak.cluster.session.timeout.minutes', 'validator.wallet.passphrase'];

/** What to do instead of a -D option, or null when the option is not a validator setting. */
export function validatorJavaPropertyAdvice(key) {
  if (!matches(REMOVED_JAVA_PROPERTIES, key) || matches(LIBRARY_JAVA_PROPERTIES, key)) return null;
  if (LAUNCHER_JAVA_PROPERTIES.includes(key)) return 'set by the launcher; drop it';
  const env = variableFor(key);
  if (GONE_JAVA_PROPERTIES.includes(key)) return ENV_FOR_JAVA_PROPERTY[key] ? `gone; export ${env} instead` : 'gone; drop it';
  return ENV_NAMES.includes(env) ? `export ${env} instead` : 'no launcher variable; it is a property of the validator\'s --config files';
}

/**
 * EXTRA_JAVA_OPTS of a launch record written before validators read config files: every -D validator setting
 * whose variable takes the same value moves to that variable. Anything else stays, for the launcher to refuse.
 */
export function migrateRecordedJavaOpts(opts) {
  const env = {};
  const javaOpts = [];
  for (const token of String(opts ?? '').split(/\s+/).filter(Boolean)) {
    const match = /^-D([^=]+)=(.*)$/.exec(token);
    const key = match?.[1];
    const variable = key && validatorJavaPropertyAdvice(key)?.startsWith('export ') && !GONE_JAVA_PROPERTIES.includes(key)
      && !NOT_SAME_VALUE.includes(key) ? variableFor(key) : null;
    if (variable) env[variable] = match[2];
    else javaOpts.push(token);
  }
  // Local prefixes turn sharding on by themselves.
  const shardingOn = javaOpts.indexOf('-Doak.sharding.enabled=true');
  if (shardingOn >= 0 && env.OAK_SHARDING_LOCAL_PREFIXES) javaOpts.splice(shardingOn, 1);
  return { env, javaOpts: javaOpts.join(' ') };
}

/** [{ option, advice }] for every -D option in OPTS that is a validator setting. Values are never returned. */
export function validatorJavaOptProblems(opts) {
  const problems = [];
  for (const token of String(opts ?? '').split(/\s+/)) {
    const match = /^-D([^=]+)/.exec(token);
    const advice = match && validatorJavaPropertyAdvice(match[1]);
    if (advice) problems.push({ advice, option: `-D${match[1]}` });
  }
  return problems;
}

function refuseJavaOpts(opts, stderr) {
  const problems = validatorJavaOptProblems(opts);
  if (problems.length === 0) return false;
  stderr('❌ EXTRA_JAVA_OPTS carries validator settings, which the validator no longer reads from -D options:');
  for (const { advice, option } of problems) stderr(`   ${option}: ${advice}`);
  stderr('   EXTRA_JAVA_OPTS is for JVM options only (heap, aeron.*, oak.log.*, oak.gc.backoff, --add-opens).');
  return true;
}

/** CLI; returns the exit code. */
export function main(argv, env = process.env, stderr = (line) => process.stderr.write(`${line}\n`)) {
  const [command, ...rest] = argv;
  if (command === 'check-java-opts') return refuseJavaOpts(rest.join(' '), stderr) ? 1 : 0;
  if (command !== 'write' || !rest[0] || rest[0].startsWith('--')) {
    stderr('Usage: validator-config.mjs write <dir> [--node-id N] [--hostnames a,b] [--base-port P] [--self-url U] [--peers u1,u2]');
    stderr('         [--socket-send-buffer B] [--socket-receive-buffer B] [--wallet-keystore PATH] [--java-opts OPTS]');
    stderr('       validator-config.mjs check-java-opts OPTS');
    return 1;
  }
  const [dir, ...options] = rest;
  const launcher = {};
  let javaOpts = '';
  for (let i = 0; i < options.length; i += 2) {
    const name = options[i].replace(/^--/, '');
    if (!options[i].startsWith('--') || i + 1 >= options.length || !(name in LAUNCHER_OPTIONS || name === 'java-opts')) {
      stderr(`❌ validator-config: unknown or incomplete option ${options[i]}`);
      return 1;
    }
    if (name === 'java-opts') javaOpts = options[i + 1];
    else launcher[name] = options[i + 1];
  }
  if (refuseJavaOpts(javaOpts, stderr)) return 1;
  let config;
  try {
    config = buildValidatorConfig(launcher, env);
  } catch (error) {
    stderr(`❌ Validator configuration: ${error.message}`);
    return 1;
  }
  writeValidatorConfig(path.resolve(dir), config);
  return 0;
}

// Run as a script. Compare real paths: the launchers may reach this file through a symlink (macOS /var -> /private/var),
// and a silent no-op here would start a validator on a stale configuration.
function invokedAsScript() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch (_error) {
    return false;
  }
}

if (invokedAsScript()) {
  process.exitCode = main(process.argv.slice(2));
}
