// Interactive control console for the local mock validator cluster.
//
// The console is a view plus a dispatcher. It never signals processes or edits runtime
// state itself: every mutation runs one of the lifecycle scripts (start-cluster.sh,
// stop-cluster.sh, member.sh), which remain usable on their own for recovery.
// Mock-local only: it probes 127.0.0.1 ports derived from the same env/launch record the
// scripts use, and shows the runtime root it controls on every frame.

import { execFile, spawn } from 'node:child_process';
import { open, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { configuredIngressAuth, createRuntimeDescriber, probeSecurity, trustedKeyCount } from './cluster-runtime.mjs';
import { flag, option } from './ops-tui.mjs';
import { validatorAuthToken } from './validator-auth.mjs';
import { migrateRecordedJavaOpts } from './validator-config.mjs';

const DEFAULT_INTERVAL_MS = 2_000;
const PROBE_TIMEOUT_MS = 1_500;
const MAX_OUTPUT_LINES = 500;
const MAX_MEMBERS = 5;
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
// CSI/OSC escapes, plus the bare carriage returns progress output uses.
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007|\u001b[()][A-Za-z0-9]/g;
const STYLES = Object.freeze({
  accent: '\u001b[36m',
  amber: '\u001b[38;5;214m',
  bold: '\u001b[1m',
  dim: '\u001b[2m',
  green: '\u001b[32m',
  red: '\u001b[31m',
  reset: '\u001b[0m',
  yellow: '\u001b[33m',
});
const KEY = Object.freeze({
  ctrlC: '\u0003',
  down: '\u001b[B',
  escape: '\u001b',
  up: '\u001b[A',
});

function paint(enabled, names, text) {
  if (!enabled) return String(text);
  return `${names.split(' ').map((name) => STYLES[name]).join('')}${text}${STYLES.reset}`;
}

export function stripAnsi(text) {
  return String(text).replace(ANSI_PATTERN, '');
}

function tildePath(value, home) {
  const text = String(value);
  return home && (text === home || text.startsWith(`${home}/`)) ? `~${text.slice(home.length)}` : text;
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d${String(hours).padStart(2, '0')}h`;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

// ps etime: [[dd-]hh:]mm:ss
export function parseEtime(value) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(String(value).trim());
  if (!match) return null;
  const [, days = '0', hours = '0', minutes, seconds] = match;
  return (((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000;
}

export function parseLaunchRecord(text) {
  const record = {};
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) record[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return record;
}

async function readText(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (_error) {
    return null;
  }
}

async function pidFileIds(pidDir) {
  try {
    return (await readdir(pidDir))
      .map((name) => /^validator-(\d+)\.pid$/.exec(name))
      .filter(Boolean)
      .map((match) => Number(match[1]));
  } catch (_error) {
    return [];
  }
}

function toPort(value, name) {
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`Invalid ${name}: ${value}`);
  }
  return port;
}

const MEMBERSHIP_KEYS = [
  ['OAK_CLUSTER_SIZE', 'size'],
  ['OAK_VALIDATOR_HTTP_BASE_PORT', 'httpBase'],
  ['OAK_VALIDATOR_HTTP_PORT_STEP', 'step'],
  ['AERON_CLUSTER_BASE_PORT', 'aeronBase'],
];

// The validator settings start-cluster.sh records (OAK_LAUNCH_CONFIG_KEYS in lifecycle/lib/launch-record.sh):
// admission, sharding, federation, GC, queue limits, durability and Aeron snapshots. member.sh refuses a restart whose environment sets one differently.
export const RECORDED_CONFIG_KEYS = Object.freeze([
  'OAK_ADMISSION_ENVELOPE',
  'OAK_SHARDING_LOCAL_PREFIXES', 'OAK_SHARDING_REMOTE_ROUTES', 'OAK_SHARDING_REMOTE_TOKEN',
  'OAK_FEDERATION_ENTERPRISE_ID', 'OAK_FEDERATION_MODE', 'OAK_FEDERATION_REGISTRY', 'OAK_FEDERATION_DIRECTORY_FILE', 'OAK_FEDERATION_POLL_MS',
  'OAK_FEDERATION_MOUNT_TOKEN',
  'OAK_GC_ENABLED', 'OAK_GC_TAIL_INTERVAL_MS', 'OAK_GC_FULL_INTERVAL_MS', 'OAK_GC_RETAINED_GENERATIONS', 'OAK_GC_FORCE_TIMEOUT_SECONDS',
  'OAK_GC_ESTIMATION_SIZE_DELTA_BYTES', 'OAK_GC_MEMORY_THRESHOLD_PERCENT',
  'OAK_GC_BINARY_ENABLED', 'OAK_GC_BINARY_INTERVAL_MS', 'OAK_GC_BINARY_GRACE_MS', 'OAK_GC_BINARY_DELETE_DELAY_MS',
  'OAK_CONSENSUS_MAX_PENDING_MESSAGES', 'OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS', 'OAK_PROPOSAL_HARD_MAX_PENDING', 'OAK_PROPOSAL_PAYLOAD_SPILL_MAX_BYTES',
  'OAK_PROPOSAL_PERSISTENCE_ENABLED', 'OAK_CLUSTER_SNAPSHOT_INTERVAL_MS', 'OAK_CLUSTER_SNAPSHOT_ENTRY_INTERVAL', 'OAK_FILESTORE_FLUSH_INTERVAL_MS',
]);

// Launch-record keys the lifecycle scripts consume. When the environment leaves one unset, the
// scripts this console runs get the running cluster's recorded value, so a member restart or a
// cluster start relaunches what is running: same ports and Aeron dirs, and the same sharding,
// federation and GC settings instead of an unsharded member. Format: lifecycle/lib/launch-record.sh.
const RESTORED_LAUNCH_KEYS = [
  'OAK_CLUSTER_NAME',
  'OAK_VALIDATOR_HTTP_BASE_PORT',
  'OAK_VALIDATOR_HTTP_PORT_STEP',
  'AERON_CLUSTER_BASE_PORT',
  'AERON_DIR_BASE',
  'AERON_RAMDISK_ROOT',
  'OAK_BLOCKCHAIN_MODE',
  'OPS_PROXY_PORT',
  'EXTRA_JAVA_OPTS',
  // The blob store by name (never a credential): a restarted member writes where its peers write.
  'OAK_BLOB_BACKEND',
  'OAK_BLOB_FILE_PATH',
  'OAK_BLOB_AWS_BUCKET',
  'OAK_BLOB_AWS_REGION',
  'OAK_BLOB_AWS_ENDPOINT',
  'OAK_BLOB_AZURE_CONTAINER',
  // The jar path only: member.sh pins the recorded sha256 itself, and a cluster start re-hashes.
  'OAK_CONSENSUS_JAR',
  // The JDK and the ingress authentication mode every member was launched with.
  'OAK_JAVA_HOME',
  'OAK_CONSENSUS_INGRESS_AUTH',
  ...RECORDED_CONFIG_KEYS,
];

// "file ~/oak-chain/blobs", "aws:bucket", "aws:bucket@endpoint" or "azure:container" from the environment
// or the launch record; "unset" when OAK_BLOB_BACKEND is missing. Names only: credentials are never read here.
function blobStoreLabel(pick, runtimeRoot, home) {
  const backend = pick('OAK_BLOB_BACKEND', '');
  if (backend === 'file') return `file ${tildePath(pick('OAK_BLOB_FILE_PATH', path.join(runtimeRoot, 'blobs')), home)}`;
  if (backend === 'aws') {
    const endpoint = pick('OAK_BLOB_AWS_ENDPOINT', '');
    return `aws:${pick('OAK_BLOB_AWS_BUCKET', '?')}${endpoint ? `@${endpoint.replace(/^https?:\/\//, '')}` : ''}`;
  }
  if (backend === 'azure') return `azure:${pick('OAK_BLOB_AZURE_CONTAINER', '?')}`;
  return backend ? `${backend}?` : 'unset';
}

// Same precedence the lifecycle scripts use: explicit option, then environment, then the
// launch record of the running cluster, then script defaults.
export async function resolveConsoleConfig({ options = {}, env = process.env, repoRoot }) {
  const home = env.HOME || os.homedir();
  const explicitRoot = option(options, 'runtime-root');
  const runtimeRoot = String(explicitRoot || env.CLUSTER_RUNTIME_ROOT || path.join(home, 'oak-chain'));
  const pidDir = explicitRoot ? path.join(runtimeRoot, 'pids') : (env.PID_DIR || path.join(runtimeRoot, 'pids'));
  const logDir = explicitRoot ? path.join(runtimeRoot, 'logs') : (env.LOG_DIR || path.join(runtimeRoot, 'logs'));
  const launchRecordPath = path.join(pidDir, 'cluster-launch.env');
  const launch = parseLaunchRecord(await readText(launchRecordPath));
  // A record written before validators read config files holds their settings as -D options in
  // EXTRA_JAVA_OPTS, which the launchers refuse: read it as if it named their variables.
  const recordMigration = migrateRecordedJavaOpts(launch.EXTRA_JAVA_OPTS);
  const migratedKeys = Object.keys(recordMigration.env);
  if (migratedKeys.length > 0) {
    launch.EXTRA_JAVA_OPTS = recordMigration.javaOpts;
    for (const key of migratedKeys) launch[key] ||= recordMigration.env[key];
  }
  const pick = (key, fallback) => env[key] || launch[key] || fallback;

  let size;
  let sizeSource;
  const sizeOption = option(options, 'cluster-size');
  if (sizeOption !== undefined && sizeOption !== true) {
    size = Number(sizeOption);
    sizeSource = 'option';
  } else if (env.OAK_CLUSTER_SIZE) {
    size = Number(env.OAK_CLUSTER_SIZE);
    sizeSource = 'env';
  } else if (launch.OAK_CLUSTER_SIZE) {
    size = Number(launch.OAK_CLUSTER_SIZE);
    sizeSource = 'launch record';
  } else if ((await pidFileIds(pidDir)).some((id) => id >= 3)) {
    size = 5;
    sizeSource = 'pid files';
  } else {
    size = 3;
    sizeSource = 'default';
  }
  if (size !== 3 && size !== 5) {
    throw new Error(`Unsupported cluster size ${size} (mock clusters are 3 or 5 members)`);
  }

  const config = {
    aeronBase: toPort(pick('AERON_CLUSTER_BASE_PORT', 9000), 'AERON_CLUSTER_BASE_PORT'),
    clusterName: pick('OAK_CLUSTER_NAME', 'single-cluster'),
    extraJavaOpts: pick('EXTRA_JAVA_OPTS', ''),
    home,
    httpBase: toPort(pick('OAK_VALIDATOR_HTTP_BASE_PORT', 8090), 'OAK_VALIDATOR_HTTP_BASE_PORT'),
    intervalMs: Number(option(options, 'interval-ms', DEFAULT_INTERVAL_MS)) || DEFAULT_INTERVAL_MS,
    blobStore: blobStoreLabel(pick, runtimeRoot, home),
    launch,
    launchRecordPath,
    lifecycleDir: String(
      option(options, 'lifecycle-dir')
        || env.OAK_LIFECYCLE_DIR
        || path.join(repoRoot, 'modes/mock/validators/lifecycle'),
    ),
    logDir,
    opsPort: toPort(pick('OPS_PROXY_PORT', 8787), 'OPS_PROXY_PORT'),
    pidDir,
    runtimeRoot,
    size,
    sizeSource,
    step: Number(pick('OAK_VALIDATOR_HTTP_PORT_STEP', 2)) || 2,
    walletFile: env.CLUSTER_WALLET_FILE || path.join(runtimeRoot, 'cluster-keystore.properties'),
    trustedKeysFile: path.join(runtimeRoot, 'pq-trusted-keys.txt'),
    // What a start launches unless toggled: the recorded (or exported) JDK, jar and ingress mode. A record
    // without the mode falls back to what validator-0's config directory sets.
    next: {
      ingressAuth: pick('OAK_CONSENSUS_INGRESS_AUTH', '')
        || (await configuredIngressAuth(path.join(runtimeRoot, 'validator-0', 'config')))
        || 'off',
      jar: pick('OAK_CONSENSUS_JAR', ''),
      javaHome: pick('OAK_JAVA_HOME', ''),
    },
    // A build launches the freshly built workspace jar, not a jar the record pins.
    jarFromRecord: !env.OAK_CONSENSUS_JAR && Boolean(launch.OAK_CONSENSUS_JAR),
    authToken: validatorAuthToken(env),
    warnings: [],
  };
  if (migratedKeys.length > 0) {
    config.warnings.push(`the launch record predates validator config files; starts pass ${migratedKeys.join(', ')} instead of -D options`);
  }

  for (const [key, field] of MEMBERSHIP_KEYS) {
    const recorded = launch[key];
    const effective = String(config[field]);
    if (recorded && recorded !== effective) {
      config.warnings.push(
        `${key}=${effective} differs from the running cluster's launch record (${recorded}); member restarts will be refused`,
      );
    }
  }

  if (env.EXTRA_JAVA_OPTS && launch.EXTRA_JAVA_OPTS && env.EXTRA_JAVA_OPTS !== launch.EXTRA_JAVA_OPTS) {
    config.warnings.push(
      'EXTRA_JAVA_OPTS differs from the running cluster\'s launch record; restarted members would get other JVM options',
    );
  }
  for (const key of RECORDED_CONFIG_KEYS) {
    if (env[key] && key in launch && env[key] !== launch[key]) {
      config.warnings.push(`${key}=${env[key]} differs from the running cluster's launch record (${launch[key] || 'unset'}); member restarts will be refused`);
    }
  }

  config.childEnv = {
    ...env,
    CLUSTER_RUNTIME_ROOT: runtimeRoot,
    LOG_DIR: logDir,
    NO_COLOR: '1',
    OAK_TUI: '0',
    PID_DIR: pidDir,
  };
  for (const key of [...RESTORED_LAUNCH_KEYS, ...migratedKeys]) {
    if (!env[key] && launch[key]) config.childEnv[key] = launch[key];
  }
  if (sizeSource === 'option') config.childEnv.OAK_CLUSTER_SIZE = String(size);
  return config;
}

async function readPid(file) {
  const text = await readText(file);
  const pid = Number(String(text ?? '').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function probeHttp(fetchImpl, url, { method = 'GET', timeoutMs = PROBE_TIMEOUT_MS, token = '' } = {}) {
  try {
    const response = await fetchImpl(url, {
      headers: token ? { Accept: 'application/json', Authorization: `Bearer ${token}` } : { Accept: 'application/json' },
      method,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let json = null;
    try {
      json = await response.json();
    } catch (_error) {
      json = null;
    }
    return { code: response.status, json };
  } catch (_error) {
    return { code: 0, json: null };
  }
}

function defaultPs(pids) {
  return new Promise((resolve) => {
    if (pids.length === 0) {
      resolve(new Map());
      return;
    }
    execFile('ps', ['-o', 'pid=,etime=,command=', '-p', pids.join(',')], { maxBuffer: 1 << 20, timeout: 2_000 }, (_error, stdout) => {
      const info = new Map();
      String(stdout ?? '').split('\n').forEach((line) => {
        const match = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(line);
        const ms = match ? parseEtime(match[2]) : null;
        if (match && ms !== null) info.set(Number(match[1]), { command: match[3], uptimeMs: ms });
      });
      resolve(info);
    });
  });
}

export function memberState({ alive, httpCode, pid }) {
  if (httpCode === 200) return alive ? 'up' : 'untracked';
  if (httpCode > 0) return alive ? 'unhealthy' : 'untracked';
  if (alive) return 'starting';
  return pid ? 'crashed' : 'stopped';
}

export function quorumSummary(config, members) {
  const voting = members.filter((member) => member.id < config.size);
  const running = voting.filter((member) => ['up', 'unhealthy', 'untracked'].includes(member.state)).length;
  const need = Math.floor(config.size / 2) + 1;
  const leader = voting.find((member) => String(member.role).toUpperCase() === 'LEADER');
  const healthy = voting.some((member) => member.clusterHealthy === true);
  return { healthy, leader: leader ? leader.id : null, need, running, size: config.size };
}

export async function probeCluster(config, deps = {}) {
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const psImpl = deps.psImpl ?? defaultPs;
  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS;
  const extraIds = (await pidFileIds(config.pidDir)).filter((id) => id >= config.size && id < MAX_MEMBERS);
  const ids = [...Array(config.size).keys(), ...new Set(extraIds)].sort((a, b) => a - b);
  const pidFile = (name) => path.join(config.pidDir, name);

  const [members, ops, sidecarPids, walletText] = await Promise.all([
    Promise.all(ids.map(async (id) => {
      const port = config.httpBase + id * config.step;
      const pid = await readPid(pidFile(`validator-${id}.pid`));
      const alive = pidAlive(pid);
      const health = await probeHttp(fetchImpl, `http://127.0.0.1:${port}/health`, { timeoutMs });
      const json = health.json && typeof health.json === 'object' ? health.json : {};
      return {
        alive,
        blobStoreType: typeof json.blobStoreType === 'string' ? json.blobStoreType : null,
        clusterHealthy: typeof json.clusterHealthy === 'boolean' ? json.clusterHealthy : null,
        httpCode: health.code,
        id,
        pid,
        port,
        reachable: json.reachableCount ?? null,
        role: json.currentRole ?? null,
        state: memberState({ alive, httpCode: health.code, pid }),
        total: json.totalMembers ?? null,
      };
    })),
    (async () => {
      const pid = await readPid(pidFile('ops-proxy.pid'));
      const probe = await probeHttp(fetchImpl, `http://127.0.0.1:${config.opsPort}/ops/v1/overview`,
        { timeoutMs, token: config.authToken });
      return { alive: pidAlive(pid), code: probe.code, pid };
    })(),
    Promise.all(['caffeinate.pid', 'validator-watchdog.pid', 'load-bottleneck-observer.pid']
      .map(async (name) => readPid(pidFile(name)))),
    readText(config.walletFile),
  ]);

  const processes = await psImpl(members.filter((member) => member.alive).map((member) => member.pid));
  const runtime = deps.runtime ?? defaultRuntime;
  await Promise.all(members.map(async (member) => {
    const info = member.alive ? processes.get(member.pid) : undefined;
    const proc = typeof info === 'number' ? { command: null, uptimeMs: info } : info;
    member.uptimeMs = proc?.uptimeMs ?? null;
    member.runtime = proc?.command ? await runtime.describe({ command: proc.command, pid: member.pid }) : null;
    member.security = member.httpCode === 200
      ? await probeSecurity(fetchImpl, member.port, config.authToken, timeoutMs)
      : null;
  }));
  // Without a recorded JDK the next start runs the installed JDK of the declared release, else the java
  // on PATH (start-cluster.sh); say which one that is.
  const defaultHome = config.next.javaHome ? null : (await runtime.defaultJavaHome?.(config.childEnv)) || null;
  const nextHome = config.next.javaHome || defaultHome || (await runtime.javaHomeOnPath?.(config.childEnv)) || null;
  const nextSource = config.next.javaHome ? 'env' : defaultHome ? 'default' : 'path';
  const [trustedKeys, nextJava, nextJar] = await Promise.all([
    trustedKeyCount(config.trustedKeysFile),
    runtime.jdkVersionOf(nextHome),
    runtime.jarLabelOf(config.next.jar || null),
  ]);

  const [sleepPid, watchdogPid, observerPid] = sidecarPids;
  const sidecar = (pid) => (pid === null ? null : pidAlive(pid));
  const walletMatch = /^walletAddress=(.+)$/m.exec(walletText ?? '');
  return {
    at: Date.now(),
    blob: { types: [...new Set(members.map((member) => member.blobStoreType).filter(Boolean))] },
    members,
    next: { javaHome: nextHome, jarLabel: nextJar, javaVersion: nextJava, source: nextSource },
    ops,
    quorum: quorumSummary(config, members),
    sidecars: { observer: sidecar(observerPid), sleep: sidecar(sleepPid), watchdog: sidecar(watchdogPid) },
    trustedKeys,
    wallet: walletMatch ? walletMatch[1].trim() : null,
  };
}

const defaultRuntime = createRuntimeDescriber();

// ---------------------------------------------------------------------------------------
// Key handling: pure state transitions. Actions are dispatched by the runner.

export function initialUiState() {
  return { build: false, confirm: null, fresh: false, ingress: null, message: null, selected: 0, view: 'ops' };
}

function memberIds(snapshot, config) {
  return snapshot?.members?.map((member) => member.id) ?? [...Array(config.size).keys()];
}

function quorumWarning(snapshot, config, memberId) {
  const member = snapshot?.members?.find((entry) => entry.id === memberId);
  const quorum = snapshot?.quorum;
  if (!member || !quorum || memberId >= config.size) return '';
  if (!['up', 'unhealthy', 'starting'].includes(member.state)) return '';
  const after = quorum.running - (member.state === 'starting' ? 0 : 1);
  if (after >= quorum.need) return '';
  return ` Leaves ${after}/${quorum.size} running; quorum needs ${quorum.need}.`;
}

const SIDECARS = [['sleep', 'sleep-guard'], ['watchdog', 'watchdog'], ['observer', 'observer']];

// Services whose pid file names a process that is gone (they died); never-started ones are "off", not down.
export function sidecarsDown(snapshot) {
  return SIDECARS.filter(([key]) => snapshot?.sidecars?.[key] === false).map(([, label]) => label);
}

function clusterFullyUp(snapshot, config) {
  const members = snapshot?.members?.filter((member) => member.id < config.size) ?? [];
  return members.length === config.size
    && members.every((member) => member.state === 'up')
    && snapshot.ops?.code === 200;
}

function runAction(label, script, args, env) {
  return env ? { args, env, label, script, type: 'run' } : { args, label, script, type: 'run' };
}

// A dispatched operation takes over the pane so its output is what you watch, and the
// fresh/build/ingress toggles apply to one start only (a lingering fresh would wipe again; the
// ingress choice is recorded by the start it was made for).
function withDispatch(result) {
  if (result.action?.type !== 'run') return result;
  const state = { ...result.state, view: 'ops' };
  if (result.action.script === 'start-cluster.sh') {
    state.fresh = false;
    state.build = false;
    state.ingress = null;
  }
  return { ...result, state };
}

// The ingress mode the next cluster start uses: the toggle, else what the cluster was launched with.
export function nextIngress(state, config) {
  return state.ingress ?? config.next.ingressAuth;
}

export function handleKey(state, key, ctx) {
  return withDispatch(reduceKey(state, key, ctx));
}

function reduceKey(state, key, ctx) {
  const { busy = false, config, snapshot } = ctx;
  const next = { ...state, message: null };

  if (state.confirm) {
    if (key === 'y' || key === 'Y') {
      return { action: state.confirm.action, state: { ...next, confirm: null } };
    }
    return { action: null, state: { ...next, confirm: null, message: { text: 'cancelled', tone: 'dim' } } };
  }

  const ids = memberIds(snapshot, config);
  const selected = ids.includes(state.selected) ? state.selected : ids[0] ?? 0;
  const confirm = (prompt, action, danger = false) => ({
    action: null,
    state: { ...next, confirm: { action, danger, prompt } },
  });
  const blocked = () => ({
    action: null,
    state: { ...next, message: { text: 'an operation is running; wait for it to finish', tone: 'yellow' } },
  });
  const root = tildePath(config.runtimeRoot, config.home);

  switch (key) {
    case 'q':
    case KEY.ctrlC:
      if (busy) {
        return confirm('An operation is still running. Interrupt it and quit?', { interrupt: true, type: 'quit' }, true);
      }
      return { action: { interrupt: false, type: 'quit' }, state: next };
    case KEY.up:
    case KEY.down: {
      const index = Math.max(0, ids.indexOf(selected));
      const delta = key === KEY.up ? -1 : 1;
      const target = ids[(index + delta + ids.length) % ids.length];
      return { action: null, state: { ...next, selected: target ?? selected } };
    }
    case '?':
      return { action: null, state: { ...next, view: state.view === 'help' ? 'ops' : 'help' } };
    case KEY.escape:
      return { action: null, state: { ...next, view: state.view === 'help' ? 'ops' : state.view } };
    case 'a':
      return { action: null, state: { ...next, ingress: nextIngress(state, config) === 'ml-dsa-65' ? 'off' : 'ml-dsa-65' } };
    case 'f':
      return { action: null, state: { ...next, fresh: !state.fresh } };
    case 'b':
      return { action: null, state: { ...next, build: !state.build } };
    case 'l':
      return { action: null, state: { ...next, view: state.view === 'ops' ? 'member' : 'ops' } };
    case 's': {
      if (busy) return blocked();
      if (!state.fresh && clusterFullyUp(snapshot, config)) {
        if (sidecarsDown(snapshot).length > 0) {
          return { action: runAction('start services', 'start-services.sh', []), state: next };
        }
        return {
          action: null,
          state: { ...next, message: { text: 'cluster already running; nothing to start', tone: 'yellow' } },
        };
      }
      const args = ['--cluster-size', String(config.size)];
      if (state.fresh) args.push('--fresh');
      if (state.build) args.push('--build');
      // The y/N confirmation below is the explicit approval start-cluster's root guard asks for
      // before a --fresh on the protected live root (OAK_ALLOW_LIVE_ROOT=1, this run only).
      const env = {};
      if (state.fresh) env.OAK_ALLOW_LIVE_ROOT = '1';
      // The chosen mode goes in as OAK_CONSENSUS_INGRESS_AUTH: written to every member's config and recorded.
      if (state.ingress) env.OAK_CONSENSUS_INGRESS_AUTH = state.ingress;
      if (state.build && config.jarFromRecord) env.OAK_CONSENSUS_JAR = '';
      const action = runAction(
        `start cluster${state.fresh ? ' (fresh)' : ''}${state.build ? ' + build' : ''}${state.ingress ? ` (ingress ${state.ingress})` : ''}`,
        'start-cluster.sh',
        args,
        Object.keys(env).length > 0 ? env : undefined,
      );
      if (state.fresh) {
        return confirm(`Fresh start wipes validator runtime state under ${root} (keystores kept). Continue?`, action, true);
      }
      return { action, state: next };
    }
    case 'x':
      if (busy) return blocked();
      return confirm(`Stop every validator and the OPS proxy under ${root}?`, runAction('stop cluster', 'stop-cluster.sh', []), true);
    case 'u':
    case 't':
    case 'r': {
      if (busy) return blocked();
      const verb = { r: 'restart', t: 'stop', u: 'start' }[key];
      const home = verb === 'stop' ? null : peerJdkHome(config, snapshot, selected);
      const action = runAction(`${verb} validator-${selected}`, 'member.sh', [verb, String(selected)], home ? { OAK_JAVA_HOME: home } : undefined);
      if (verb === 'start') return { action, state: next };
      const warning = quorumWarning(snapshot, config, selected);
      if (warning) return confirm(`${verb === 'stop' ? 'Stop' : 'Restart'} validator-${selected}?${warning}`, action, true);
      return { action, state: next };
    }
    case 'k': {
      if (busy) return blocked();
      const action = runAction(`kill validator-${selected}`, 'member.sh', ['kill', String(selected)]);
      return confirm(`Hard-kill validator-${selected} (SIGKILL, simulated crash)?${quorumWarning(snapshot, config, selected)}`, action, true);
    }
    default:
      if (/^[0-9]$/.test(key)) {
        const id = Number(key);
        if (ids.includes(id)) return { action: null, state: { ...next, selected: id } };
        return { action: null, state: { ...next, message: { text: `no member ${id}`, tone: 'yellow' } } };
      }
      return { action: null, state: next };
  }
}

export function splitKeys(chunk) {
  const keys = [];
  const text = String(chunk);
  for (let index = 0; index < text.length;) {
    if (text[index] === '\u001b' && text[index + 1] === '[' && index + 2 < text.length) {
      keys.push(text.slice(index, index + 3));
      index += 3;
    } else {
      keys.push(text[index]);
      index += 1;
    }
  }
  return keys;
}

// ---------------------------------------------------------------------------------------
// Rendering: returns plain lines (optionally styled). Width is enforced on free text; the
// runner also disables terminal autowrap so a long styled line clips instead of wrapping.

function fit(text, width) {
  const chars = Array.from(String(text));
  return chars.length <= width ? chars.join('') : `${chars.slice(0, Math.max(0, width - 1)).join('')}…`;
}

function visibleLength(text) {
  return Array.from(stripAnsi(text)).length;
}

const ANSI_STICKY = new RegExp(ANSI_PATTERN.source, 'y');

// Truncate to a visible width without splitting escape sequences.
export function clip(line, width) {
  if (visibleLength(line) <= width) return line;
  let out = '';
  let visible = 0;
  let index = 0;
  while (index < line.length && visible < width - 1) {
    ANSI_STICKY.lastIndex = index;
    const escape = ANSI_STICKY.exec(line);
    if (escape) {
      out += escape[0];
      index += escape[0].length;
      continue;
    }
    const char = String.fromCodePoint(line.codePointAt(index));
    out += char;
    index += char.length;
    visible += 1;
  }
  return `${out}…${line.includes('\u001b[') ? STYLES.reset : ''}`;
}

function spread(left, right, width) {
  const gap = width - visibleLength(left) - visibleLength(right);
  return gap >= 2 ? `${left}${' '.repeat(gap)}${right}` : `${left}  ${right}`;
}

const STATE_STYLE = {
  crashed: ['✕', 'red', 'crashed'],
  starting: ['◌', 'yellow', 'starting'],
  stopped: ['○', 'dim', 'stopped'],
  unhealthy: ['◐', 'yellow', 'unhealthy'],
  untracked: ['▲', 'yellow', 'untracked'],
  up: ['●', 'green', 'up'],
};

function serviceMark(color, ok, label) {
  if (ok === null) return paint(color, 'dim', `○ ${label}`);
  return ok ? `${paint(color, 'green', '●')} ${label}` : `${paint(color, 'red', '✕')} ${label}`;
}

// Sidecars: running, died (pid file left behind) or never started.
function sidecarMark(color, state, label) {
  if (state === null) return paint(color, 'dim', `○ ${label} off`);
  return state ? `${paint(color, 'green', '●')} ${label}` : `${paint(color, 'red', '✕')} ${label} ${paint(color, 'red', 'down')}`;
}

// Members that run another JDK or jar than their peers.
export function runtimeDrift(snapshot) {
  const running = snapshot.members.filter((member) => member.alive && member.runtime);
  const warnings = [];
  for (const [field, label] of [['jdkVersion', 'JDKs'], ['jarLabel', 'jars']]) {
    const groups = new Map();
    running.forEach((member) => {
      const value = member.runtime[field] ?? 'unknown';
      groups.set(value, [...(groups.get(value) ?? []), member.id]);
    });
    if (groups.size > 1) {
      warnings.push(`members run different ${label}: ${[...groups].map(([value, ids]) => `${ids.join(',')} → ${value}`).join(' · ')}`);
    }
  }
  return warnings;
}

function securityLine(color, snapshot) {
  const label = paint(color, 'bold', ' SECURITY ');
  const answers = snapshot.members.filter((member) => member.security);
  if (answers.length === 0) return `${label} ${paint(color, 'dim', '— no member answered /v1/config')}`;
  const rejected = answers.filter((member) => member.security.status !== 200);
  if (rejected.length === answers.length) {
    return `${label} ${paint(color, 'red', `✕ the validators reject this console's token (HTTP ${rejected[0].security.status})`)}`;
  }
  const ok = answers.filter((member) => member.security.status === 200);
  const all = (field, value) => ok.every((member) => member.security[field] === value);
  const groups = (field) => {
    const map = new Map();
    ok.forEach((member) => map.set(String(member.security[field]), [...(map.get(String(member.security[field])) ?? []), member.id]));
    return map;
  };
  const parts = [];
  parts.push(all('authRequired', true) ? `${paint(color, 'green', '●')} token required` : `${paint(color, 'yellow', '▲')} token optional`);
  const ingress = groups('ingressAuth');
  if (ingress.size > 1) {
    parts.push(paint(color, 'yellow', `▲ ingress mixed: ${[...ingress].map(([mode, ids]) => `${ids.join(',')} ${mode}`).join(' · ')}`));
  } else if (ingress.has('ml-dsa-65')) {
    const keys = snapshot.trustedKeys === null || snapshot.trustedKeys === undefined ? '' : ` (${snapshot.trustedKeys} trusted keys)`;
    parts.push(`${paint(color, 'green', '●')} ingress ml-dsa-65${keys}`);
  } else {
    parts.push(paint(color, 'dim', `○ ingress ${[...ingress.keys()][0] ?? 'off'}`));
  }
  parts.push(all('verifyOnApply', true) ? `${paint(color, 'green', '●')} verify on apply` : `${paint(color, 'yellow', '▲')} verify on apply off`);
  parts.push(all('tls', true) ? `${paint(color, 'green', '●')} tls` : paint(color, 'dim', '○ tls off'));
  if (rejected.length > 0) parts.push(paint(color, 'red', `✕ token rejected by ${rejected.map((member) => member.id).join(',')}`));
  return `${label} ${parts.join('   ')}`;
}

// The JDK every other running member runs, when the launch record names none and they agree: a member
// started or restarted from here runs it, not whatever java is on this shell's PATH.
export function peerJdkHome(config, snapshot, exclude = null) {
  if (config.next.javaHome) return null;
  const homes = new Set(snapshot.members
    .filter((member) => member.alive && member.id !== exclude && member.runtime?.jdkHome)
    .map((member) => member.runtime.jdkHome));
  return homes.size === 1 ? [...homes][0] : null;
}

// Warns when no JDK is recorded and the JDK a cluster start would run is not the one the members run, or null.
export function pathJdkWarning(config, snapshot) {
  const peers = peerJdkHome(config, snapshot);
  const next = snapshot.next;
  if (!peers || !next?.javaHome || next.javaHome === peers) return null;
  const members = snapshot.members.find((member) => member.runtime?.jdkHome === peers).runtime.jdkVersion ?? peers;
  const onPath = next.javaVersion ?? next.javaHome;
  const which = next.source === 'default' ? `the installed JDK ${onPath} is next` : `java on PATH is ${onPath}`;
  return `${which}, members run ${members}: u and r keep ${members}, a cluster start would use ${onPath}`;
}

// What changed outside this console since its last operation ended, or null.
export function changedOutside(op, snapshot, config) {
  if (!op || op.endedAt === null) return null;
  const launchedAt = Date.parse(config.launch.LAUNCHED_AT ?? '');
  if (Number.isFinite(launchedAt) && launchedAt > op.endedAt + 1_000) {
    return `the cluster was launched at ${clock(launchedAt)}`;
  }
  const started = snapshot.members
    .filter((member) => member.alive && member.uptimeMs !== null && snapshot.at - member.uptimeMs > op.endedAt + 5_000)
    .map((member) => `validator-${member.id}`);
  return started.length > 0 ? `${started.join(', ')} started` : null;
}

// The one obvious next step for the state on screen, or ''.
export function nextHint(config, snapshot) {
  const voting = snapshot.members.filter((member) => member.id < config.size);
  if (snapshot.quorum.running === 0) return 's starts the cluster';
  const down = voting.find((member) => ['stopped', 'crashed'].includes(member.state));
  if (down) return `validator-${down.id} is down: press ${down.id}, then u starts it`;
  const drift = runtimeDrift(snapshot);
  if (drift.length > 0) {
    if (config.next.javaHome) return 'members differ: select the odd one out, r restarts it as recorded';
    const odd = voting.find((member) => member.alive && member.runtime?.jdkHome
      && peerJdkHome(config, snapshot, member.id) && peerJdkHome(config, snapshot, member.id) !== member.runtime.jdkHome);
    if (odd) return `validator-${odd.id} runs another JDK: press ${odd.id}, then r restarts it on its peers' JDK`;
    return 'members differ and no JDK is recorded: x then s restarts all on one JDK (stores kept)';
  }
  if (snapshot.quorum.leader === null) return 'no leader yet: an election takes a few seconds';
  const services = sidecarsDown(snapshot);
  if (services.length > 0) return `${services.join(', ')} down: s starts them`;
  return '';
}

function helpLines() {
  return [
    'CLUSTER   s  start the cluster; when every member is up, start the services that are down',
    '          x  stop every validator and the OPS proxy (asks first)',
    '          f  next start is fresh: wipes validator state, keeps keystores (asks first)',
    '          b  next start builds the workspace jar first',
    '          a  next start: ingress auth ml-dsa-65 or off (members restarted later keep it)',
    'MEMBER    ↑↓ or 0-4 select · u start · t stop · r restart · k kill (simulated crash)',
    '          a member always restarts with the JDK, jar and options the cluster was launched with',
    '          (no JDK recorded: the JDK its running peers share, not the java on this shell\'s PATH)',
    'VIEW      l  this pane: operation output or the selected member\'s log · ? this help · q quit',
    '',
    'STATES    ● up   ◌ starting   ◐ unhealthy   ▲ untracked (answers, no pid file)   ✕ crashed   ○ stopped',
    'SERVICES  ● running   ✕ down (died; s starts it)   ○ off (not started)',
    'SECURITY  token, ingress auth and verify-on-apply as each member reports them (/v1/config)',
    'jdk, jar  what each running member executes: its java binary and the jar\'s source revision',
  ];
}

function shortWallet(wallet) {
  if (!wallet) return 'none';
  return wallet.length > 14 ? `${wallet.slice(0, 6)}…${wallet.slice(-4)}` : wallet;
}

function clock(now) {
  return new Date(now).toTimeString().slice(0, 8);
}

export function formatLaunched(iso, now) {
  if (!iso) return '';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return String(iso);
  return `${new Date(at).toTimeString().slice(0, 5)} (${formatDuration(Math.max(0, now - at))} ago)`;
}

// What the pane shows before this session has run anything: either a cold-start hint or a
// summary of the cluster the console attached to.
function idlePane(config, snapshot, { color, now, changed = null, op = null }) {
  const members = snapshot.members.filter((member) => member.id < config.size);
  const live = members.filter((member) => ['up', 'unhealthy', 'starting'].includes(member.state));
  const down = members.filter((member) => ['stopped', 'crashed'].includes(member.state));
  const crashed = down.filter((member) => member.state === 'crashed');
  const root = tildePath(config.runtimeRoot, config.home);
  const launched = formatLaunched(config.launch.LAUNCHED_AT, now);

  if (live.length === 0) {
    const header = paint(color, 'dim', ' OPERATION  none yet · press s to start the cluster');
    const lines = crashed.length > 0
      ? [`${crashed.map((member) => `validator-${member.id}`).join(', ')} left stale pid files (crashed or killed outside the scripts); s starts the cluster cleanly.`]
      : [];
    return { header, lines };
  }

  const header = ` ${paint(color, 'bold', 'ATTACHED')}  ${paint(color, 'green', '●')} cluster already running · ${live.length}/${config.size} up${launched ? ` · launched ${launched}` : ''}`;
  const lines = changed && op
    ? [paint(color, 'yellow', `Since this console's last operation (${op.label}, ${clock(op.endedAt)}), ${changed} outside it.`)]
    : [`Picked up the cluster running under ${root}${launched ? `, launched ${launched}` : ''}.`];
  if (down.length > 0) {
    down.forEach((member) => {
      lines.push(`validator-${member.id} is ${member.state === 'crashed' ? 'down (crashed, stale pid file)' : 'stopped'}: select it and press u to bring it back.`);
    });
  } else {
    lines.push('Nothing to start. Act on it from here:');
  }
  lines.push(
    '',
    '  member   ↑↓ or 0-4 select · t stop · k kill (crash) · r restart · u start',
    `  cluster  x stop all · ${down.length > 0 ? 's start missing members' : 'f then s for a fresh restart'}`,
    '  logs     l switches this pane to the selected member\'s log · ? explains every key and mark',
  );
  return { header, lines };
}

export function renderStatusLines(config, snapshot, { color = false, now = Date.now(), selected = null, width = 100 } = {}) {
  const lines = [];
  const rule = paint(color, 'accent', '─'.repeat(Math.max(20, width)));
  const root = tildePath(config.runtimeRoot, config.home);
  const launchedText = formatLaunched(config.launch.LAUNCHED_AT, now);
  const launched = launchedText ? ` · launched ${launchedText}` : '';

  lines.push(spread(`${paint(color, 'bold accent', ' OAK CHAIN')} ${paint(color, 'dim', 'mock console')}`, paint(color, 'dim', clock(now)), width));
  lines.push(` cluster ${paint(color, 'bold', config.clusterName)} · ${config.size} members ${paint(color, 'dim', `(${config.sizeSource})`)} · runtime ${paint(color, 'bold', root)}`);
  lines.push(paint(color, 'dim', fit(` ports http ${config.httpBase}+${config.step}n · aeron ${config.aeronBase} · ops :${config.opsPort} · blob ${config.blobStore}${launched}`, width)));
  const warnings = [...config.warnings];
  if (snapshot.members.some((member) => member.state === 'untracked')) {
    warnings.push(`validator ports answer but ${root} tracks no pid for them: a cluster may be running under another CLUSTER_RUNTIME_ROOT`);
  }
  if (snapshot.members.some((member) => member.id >= config.size && member.alive)) {
    warnings.push(`members outside the ${config.size}-member membership are running`);
  }
  warnings.push(...runtimeDrift(snapshot));
  const pathJdk = pathJdkWarning(config, snapshot);
  if (pathJdk) warnings.push(pathJdk);
  warnings.forEach((warning) => lines.push(paint(color, 'yellow', fit(` ▲ ${warning}`, width))));
  lines.push(rule);

  const { quorum } = snapshot;
  let quorumText;
  if (quorum.running === 0) {
    quorumText = paint(color, 'dim', 'cluster stopped');
  } else {
    const ok = quorum.running >= quorum.need;
    const mark = ok ? paint(color, 'green', '✔') : paint(color, 'red', '✕');
    const leader = quorum.leader === null ? paint(color, 'yellow', 'no leader') : `leader ${paint(color, 'yellow', quorum.leader)}`;
    const health = quorum.healthy ? paint(color, 'green', 'healthy') : paint(color, 'yellow', 'not healthy');
    quorumText = `quorum ${mark} ${quorum.running}/${quorum.size} running · need ${quorum.need} · ${leader} · ${health}`;
  }
  lines.push(spread(paint(color, 'bold', ' MEMBERS'), quorumText, width));
  lines.push(paint(color, 'dim', `    id ${'state'.padEnd(13)}${'role'.padEnd(12)}${'http'.padEnd(8)}${'pid'.padEnd(9)}${'uptime'.padEnd(9)}${'view'.padEnd(6)}${'jdk'.padEnd(12)}jar`));
  snapshot.members.forEach((member) => {
    const [glyph, tone, label] = STATE_STYLE[member.state];
    const marker = member.id === selected ? paint(color, 'accent bold', '▸') : ' ';
    const role = member.role ? String(member.role) : '—';
    const roleText = role.toUpperCase() === 'LEADER' ? paint(color, 'yellow bold', role.padEnd(10)) : role.padEnd(10);
    const view = member.reachable !== null && member.total !== null ? `${member.reachable}/${member.total}` : '—';
    const outside = member.id >= config.size ? paint(color, 'yellow', '  outside membership') : '';
    const idText = member.id === selected ? paint(color, 'bold', String(member.id)) : String(member.id);
    lines.push([
      `  ${marker} ${idText} `,
      ` ${paint(color, tone, `${glyph} ${label.padEnd(10)}`)}`,
      ` ${roleText}`,
      `  :${String(member.port).padEnd(5)}`,
      `  ${String(member.alive ? member.pid : '—').padEnd(7)}`,
      `  ${(member.uptimeMs === null ? '—' : formatDuration(member.uptimeMs)).padEnd(7)}`,
      `  ${view.padEnd(4)}`,
      `  ${String(member.runtime?.jdkVersion ?? '—').padEnd(10)}`,
      `  ${member.runtime?.jarLabel ?? '—'}${outside}`,
    ].join(''));
  });

  const opsOk = snapshot.ops.code === 200 ? true : (snapshot.ops.alive || snapshot.ops.pid ? false : null);
  // Members report the blob store they run on (aws or azure); none answering leaves it unknown.
  const blobTypes = snapshot.blob?.types ?? [];
  const blobOk = blobTypes.length === 0 ? null : blobTypes.every((type) => ['aws', 'azure', 'file'].includes(type)) && blobTypes.length === 1;
  lines.push([
    paint(color, 'bold', ' SERVICES '),
    ` ${serviceMark(color, opsOk, `ops :${config.opsPort}`)}`,
    `   ${serviceMark(color, blobOk, `blob ${blobTypes.length ? blobTypes.join('/') : '—'}`)}`,
    ...SIDECARS.map(([key, label]) => `   ${sidecarMark(color, snapshot.sidecars[key], label)}`),
    `   wallet ${paint(color, 'amber', shortWallet(snapshot.wallet))}`,
  ].join(''));
  lines.push(securityLine(color, snapshot));
  return lines.map((line) => clip(line, width));
}

function operationHeader(op, { color, now, spinnerFrame }) {
  if (!op) return paint(color, 'dim', ' OPERATION  none yet · press s to start the cluster');
  const command = paint(color, 'dim', `${op.script} ${op.args.join(' ')}`.trim());
  if (op.endedAt === null) {
    const spin = paint(color, 'accent', SPINNER[spinnerFrame % SPINNER.length]);
    return ` OPERATION  ${spin} ${paint(color, 'bold', op.label)}  ${formatDuration(now - op.startedAt)}  ${command}`;
  }
  const duration = formatDuration(op.endedAt - op.startedAt);
  if (op.code === 0) return ` OPERATION  ${paint(color, 'green', '✔')} ${op.label} · ${duration}  ${command}`;
  return ` OPERATION  ${paint(color, 'red', '✕')} ${op.label} · exit ${op.code} · ${duration}  ${command}`;
}

// Say which run the visible log lines belong to, so an old tail is never mistaken for live.
function memberLogNote(snapshot, memberId, mtimeMs, { color, now }) {
  if (mtimeMs === null) return '';
  const member = snapshot.members.find((entry) => entry.id === memberId);
  const lastWrite = paint(color, 'dim', ` · last write ${clock(mtimeMs)} (${formatDuration(now - mtimeMs)} ago)`);
  if (!member || !member.alive) return `${paint(color, 'yellow', ' · member down: previous run')}${lastWrite}`;
  if (member.uptimeMs !== null && mtimeMs < now - member.uptimeMs) {
    return `${paint(color, 'yellow', ' · earlier run; nothing from the current process yet')}${lastWrite}`;
  }
  return lastWrite;
}

export function renderConsole(view) {
  const {
    color = false,
    config,
    height = 30,
    memberLog = [],
    memberLogMtime = null,
    now = Date.now(),
    op = null,
    output = [],
    snapshot,
    spinnerFrame = 0,
    ui,
    width = 100,
  } = view;
  const busy = Boolean(op && op.endedAt === null);
  const top = renderStatusLines(config, snapshot, { color, now, selected: ui.selected, width });
  const rule = paint(color, 'accent', '─'.repeat(Math.max(20, width)));

  const changed = changedOutside(op, snapshot, config);
  const idle = (!op && output.length === 0) || changed ? idlePane(config, snapshot, { changed, color, now, op }) : null;
  let header;
  let source;
  if (ui.view === 'help') {
    header = ` ${paint(color, 'bold', 'HELP')}  ${paint(color, 'dim', '? or Esc closes')}`;
    source = helpLines();
  } else if (ui.view === 'member') {
    header = ` LOG  ${paint(color, 'bold', `validator-${ui.selected}.log`)}${memberLogNote(snapshot, ui.selected, memberLogMtime, { color, now })}  ${paint(color, 'dim', tildePath(config.logDir, config.home))}`;
    source = memberLog;
  } else if (idle) {
    ({ header, lines: source } = idle);
  } else {
    header = operationHeader(op, { color, now, spinnerFrame });
    source = output;
  }

  const toggle = (enabled) => (enabled ? paint(color, 'green', '● on ') : paint(color, 'dim', '○ off'));
  const ingress = nextIngress(ui, config);
  const ingressText = ingress === 'ml-dsa-65' ? paint(color, 'green', '● ml-dsa-65') : paint(color, 'dim', '○ off');
  const java = config.next.javaHome
    ? `java ${snapshot.next?.javaVersion ?? tildePath(config.next.javaHome, config.home)}`
    : snapshot.next?.source === 'default'
      ? `java ${snapshot.next.javaVersion ?? tildePath(snapshot.next.javaHome, config.home)} (installed)`
      : `java on PATH${snapshot.next?.javaVersion ? ` (${snapshot.next.javaVersion})` : ''}`;
  const jar = config.next.jar && !(ui.build && config.jarFromRecord)
    ? `jar ${snapshot.next?.jarLabel ?? path.basename(config.next.jar)}` : 'workspace jar';
  const toggles = [
    ` next start  ${paint(color, 'dim', `${java} · ${jar}`)}  `,
    ` ${paint(color, 'bold', '[f]')} fresh ${toggle(ui.fresh)}`,
    `  ${paint(color, 'bold', '[b]')} build ${toggle(ui.build)}`,
    `  ${paint(color, 'bold', '[a]')} ingress ${ingressText}${ui.ingress ? paint(color, 'yellow', ' *') : ''}`,
  ].join('');
  const hint = busy ? '' : nextHint(config, snapshot);
  const message = ui.message ? paint(color, ui.message.tone, ui.message.text) : (hint ? paint(color, 'accent', `→ ${hint}`) : '');

  let keys;
  if (ui.confirm) {
    keys = paint(color, ui.confirm.danger ? 'red bold' : 'yellow bold', fit(` ? ${ui.confirm.prompt}  [y/N]`, width));
  } else {
    const mutate = (text) => (busy ? paint(color, 'dim', text) : text);
    const k = (text) => paint(color, 'bold', text);
    keys = [
      paint(color, 'dim', ' cluster '),
      mutate(`${k('s')} start  ${k('x')} stop all`),
      paint(color, 'dim', ' │ member '),
      `${k('↑↓')}/${k('0-4')} select  `,
      mutate(`${k('u')} start  ${k('t')} stop  ${k('r')} restart  ${k('k')} kill`),
      paint(color, 'dim', ' │ '),
      `${k('l')} ${ui.view === 'member' ? 'op output' : 'member log'}  ${k('?')} help  ${k('q')} quit`,
    ].join('');
  }

  const fixed = top.length + 1 + 1 + 1 + 2;
  const paneHeight = Math.max(3, height - fixed);
  const pane = source.slice(-paneHeight).map((line) => `${paint(color, 'dim', ' │')} ${fit(line, width - 4)}`);
  while (pane.length < paneHeight) pane.push(paint(color, 'dim', ' │'));

  // A message too long to share the toggles line takes the rule above it instead of being cut.
  const inline = !message || visibleLength(toggles) + 2 + visibleLength(message) <= width;
  const lower = inline ? rule : ` ${message} ${paint(color, 'accent', '─'.repeat(Math.max(0, width - visibleLength(message) - 2)))}`;
  return [...top, rule, header, ...pane, lower, inline ? spread(toggles, message, width) : toggles, keys].map((line) => clip(line, width));
}

// ---------------------------------------------------------------------------------------
// Runner

async function tailLines(file, maxLines) {
  let handle;
  try {
    handle = await open(file, 'r');
    const { mtimeMs, size } = await handle.stat();
    const length = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split(/\r?\n|\r/).map(stripAnsi).filter((line) => line.length > 0).slice(-maxLines);
    return { lines: lines.length > 0 ? lines : ['(log is empty: reset by a fresh start, or nothing written yet)'], mtimeMs };
  } catch (_error) {
    return { lines: [`(no log yet: ${file})`], mtimeMs: null };
  } finally {
    await handle?.close();
  }
}

function colorEnabled(options, stdout) {
  if (flag(options, 'no-color') || process.env.NO_COLOR !== undefined) return false;
  if (flag(options, 'color')) return true;
  return Boolean(stdout.isTTY);
}

export async function runMockConsole(options = {}, { repoRoot, env = process.env } = {}) {
  const { stdin, stdout } = process;
  let config = await resolveConsoleConfig({ env, options, repoRoot });
  const color = colorEnabled(options, stdout);

  if (flag(options, 'once') || !stdin.isTTY || !stdout.isTTY) {
    const snapshot = await probeCluster(config);
    stdout.write(`${renderStatusLines(config, snapshot, { color, width: stdout.columns || 160 }).join('\n')}\n`);
    return;
  }

  let ui = initialUiState();
  let snapshot = await probeCluster(config);
  let op = null;
  let child = null;
  let memberLog = [];
  let memberLogMtime = null;
  let spinnerFrame = 0;
  let polling = false;
  let pendingPartial = '';
  const output = [];

  const pushOutput = (text) => {
    const lines = `${pendingPartial}${text}`.split(/\r?\n|\r/);
    pendingPartial = lines.pop() ?? '';
    lines.map(stripAnsi).forEach((line) => output.push(line));
    if (output.length > MAX_OUTPUT_LINES) output.splice(0, output.length - MAX_OUTPUT_LINES);
  };

  const draw = () => {
    const width = stdout.columns || 100;
    const height = stdout.rows || 30;
    const lines = renderConsole({
      color, config, height, memberLog, memberLogMtime, now: Date.now(), op, output, snapshot, spinnerFrame, ui, width,
    }).slice(0, height);
    // Erase each line before writing it: with autowrap off the cursor parks on the last
    // column, so a trailing erase-to-end-of-line would delete a full-width line's last cell.
    stdout.write(`\u001b[H${lines.map((line) => `\u001b[2K${line}`).join('\n')}\u001b[J`);
  };

  const poll = async () => {
    if (polling) return;
    polling = true;
    try {
      config = await resolveConsoleConfig({ env, options, repoRoot });
      snapshot = await probeCluster(config);
      if (ui.view === 'member') {
        ({ lines: memberLog, mtimeMs: memberLogMtime } = await tailLines(path.join(config.logDir, `validator-${ui.selected}.log`), 200));
      }
    } catch (error) {
      ui = { ...ui, message: { text: `probe failed: ${error.message}`, tone: 'red' } };
    } finally {
      polling = false;
      draw();
    }
  };

  const runScript = (action) => {
    const scriptPath = path.join(config.lifecycleDir, action.script);
    output.push('', `── ${action.label} · ${clock(Date.now())} · ${action.script} ${action.args.join(' ')}`.trim());
    pendingPartial = '';
    op = { args: action.args, code: null, endedAt: null, label: action.label, script: action.script, startedAt: Date.now() };
    const current = op;
    child = spawn('bash', [scriptPath, ...action.args], {
      cwd: config.lifecycleDir,
      detached: true,
      env: { ...config.childEnv, ...action.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (text) => { pushOutput(text); draw(); });
    child.stderr.on('data', (text) => { pushOutput(text); draw(); });
    child.on('error', (error) => {
      pushOutput(`failed to run ${scriptPath}: ${error.message}\n`);
      current.code = 127;
      current.endedAt = Date.now();
      draw();
    });
    child.on('exit', (code, signal) => {
      if (pendingPartial) pushOutput('\n');
      current.code = code ?? (signal ? `signal ${signal}` : 1);
      current.endedAt = Date.now();
      child = null;
      void poll();
    });
  };

  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const timers = [];
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    timers.forEach((timer) => clearInterval(timer));
    try {
      stdin.setRawMode(false);
    } catch (_error) {
      // stdin may already be closed.
    }
    stdin.pause();
    stdout.write('\u001b[?7h\u001b[?25h\u001b[?1049l');
  };
  const quit = (interrupt) => {
    if (child) {
      if (interrupt) {
        try {
          process.kill(-child.pid, 'SIGTERM');
        } catch (_error) {
          // Already gone.
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }
    restore();
    finish();
  };

  process.once('exit', restore);
  for (const signal of ['SIGTERM', 'SIGHUP']) {
    process.once(signal, () => { quit(true); process.exit(0); });
  }

  stdout.write('\u001b[?1049h\u001b[?25l\u001b[?7l\u001b[2J');
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();
  stdin.on('data', (chunk) => {
    for (const key of splitKeys(chunk)) {
      const busy = Boolean(op && op.endedAt === null);
      const previousView = ui.view;
      const previousSelected = ui.selected;
      const result = handleKey(ui, key, { busy, config, snapshot });
      ui = result.state;
      if (result.action?.type === 'quit') {
        quit(result.action.interrupt);
        return;
      }
      if (result.action?.type === 'run') runScript(result.action);
      if (ui.view === 'member' && (previousView !== 'member' || previousSelected !== ui.selected)) void poll();
    }
    draw();
  });
  stdout.on('resize', draw);

  timers.push(setInterval(() => { void poll(); }, config.intervalMs));
  timers.push(setInterval(() => {
    if (op && op.endedAt === null) {
      spinnerFrame += 1;
      draw();
    }
  }, 120));
  draw();
  await done;
}
