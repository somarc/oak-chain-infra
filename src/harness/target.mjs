// Target binding, risk-class authorization and provenance (charter §3, §5.1).
//
// A run always names its runtime root explicitly in the manifest. Anything above read-only
// needs an explicit --allow-class, and the long-lived legacy root (~/oak-chain) additionally
// needs --allow-live-root (charter §3.2). Controlled faults (class C) never run on the legacy
// root: they signal validator processes, and §3.2 keeps that root free of faults.
// Destructive campaigns (class D: wipes, corruption, small-cap overload) run only on a root
// proven disposable (classifyRoot): strictly inside ~/oak-chain-charter/, or carrying the marker
// file DISPOSABLE_MARKER. The legacy root, any OAK_PROTECTED_ROOTS entry and any ancestor of one
// are never disposable, whatever the flags (--allow-live-root and OAK_ALLOW_LIVE_ROOT do not apply).

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { resolveConsoleConfig } from '../mock-console.mjs';

const run = promisify(execFile);
// Names that hold secrets never reach the evidence (OAK_BLOB_AZURE_CONNECTION_STRING embeds an account key).
const SECRET_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|PRIVATE|MNEMONIC|CREDENTIAL|CONNECTION_STRING)/i;
const ENV_PATTERN = /^(OAK_|CLUSTER_|AERON_|OPS_PROXY|PID_DIR$|LOG_DIR$)/;

export const RISK_CLASSES = Object.freeze({
  A: 'read-only',
  B: 'bounded mutation (disposable namespace, 1-2 clients, <=50 operations, no signals)',
  C: 'controlled fault',
  D: 'destructive',
});

function flag(options, name) {
  const value = options[name];
  if (typeof value === 'string') return value.toLowerCase() !== 'false';
  return Boolean(value);
}

export async function resolveTarget({ env = process.env, options = {}, repoRoot }) {
  const config = await resolveConsoleConfig({ env, options, repoRoot });
  const nodes = [...Array(config.size).keys()].map((id) => {
    const port = config.httpBase + id * config.step;
    return {
      id,
      pidFile: path.join(config.pidDir, `validator-${id}.pid`),
      port,
      storeDir: path.join(config.runtimeRoot, `validator-${id}`),
      url: `http://127.0.0.1:${port}`,
    };
  });
  const legacyRoot = path.join(config.home, 'oak-chain');
  const rootClass = classifyRoot(config.runtimeRoot, { env, home: config.home });
  return {
    ...config,
    isLegacyRoot: path.resolve(config.runtimeRoot) === path.resolve(legacyRoot) || rootClass.kind === 'protected',
    rootClass,
    nodes,
    // The OAK workspace holding jackrabbit-oak; OAK_ROOT wins (a Studio worktree is not inside it).
    oakRoot: path.resolve(env.OAK_ROOT || path.resolve(repoRoot, '..')),
    repoRoot,
  };
}

// Marker an operator puts in a runtime root to declare it throwaway (`touch <root>/.oak-chain-disposable`).
export const DISPOSABLE_MARKER = '.oak-chain-disposable';

function physical(p) {
  try {
    return realpathSync(p);
  } catch (_error) {
    return path.resolve(p);
  }
}

const inside = (child, parent) => child.startsWith(`${parent}${path.sep}`);

// Is this runtime root disposable (class D may wipe, corrupt and overload it)? Compares physical
// paths, so a symlink to the live root is the live root. Returns { disposable, kind, reason }:
// kind 'protected' (the live root or an OAK_PROTECTED_ROOTS entry), 'ancestor' (holds one),
// 'charter' (strictly inside ~/oak-chain-charter/), 'marked' (has the marker) or 'unproven'.
export function classifyRoot(runtimeRoot, { env = process.env, home = os.homedir() } = {}) {
  const root = physical(String(runtimeRoot || ''));
  const protectedRoots = [path.join(home, 'oak-chain'), ...String(env.OAK_PROTECTED_ROOTS ?? '').split(':').filter(Boolean)]
    .map((entry) => physical(entry));
  if (!runtimeRoot) return { disposable: false, kind: 'unproven', reason: 'no runtime root bound', root };
  const hit = protectedRoots.find((entry) => entry === root);
  if (hit) return { disposable: false, kind: 'protected', reason: `${root} is a protected live runtime root`, root };
  const held = protectedRoots.find((entry) => inside(entry, root));
  if (held || root === path.parse(root).root || root === physical(home)) {
    return { disposable: false, kind: 'ancestor', reason: `${root} contains the protected root ${held ?? '(home or filesystem root)'}`, root };
  }
  if (inside(root, physical(path.join(home, 'oak-chain-charter')))) {
    return { disposable: true, kind: 'charter', reason: `inside ${path.join(home, 'oak-chain-charter')}/`, root };
  }
  if (existsSync(path.join(root, DISPOSABLE_MARKER))) {
    return { disposable: true, kind: 'marked', reason: `marked disposable by ${DISPOSABLE_MARKER}`, root };
  }
  return {
    disposable: false, kind: 'unproven',
    reason: `${root} is neither inside ~/oak-chain-charter/ nor marked with ${DISPOSABLE_MARKER}`, root,
  };
}

export function authorizeRiskClass(target, riskClass, options = {}) {
  if (!RISK_CLASSES[riskClass]) throw new Error(`Unknown risk class ${riskClass}`);
  if (riskClass === 'A') return [];
  if (riskClass === 'D') {
    // Never on the live root, whatever the flags; only on a root proven disposable.
    const rootClass = target.rootClass ?? classifyRoot(target.runtimeRoot, { home: target.home });
    if (target.isLegacyRoot || !rootClass.disposable) {
      throw new Error(
        `Risk class D (${RISK_CLASSES.D}) runs only on a disposable runtime root; refusing ${target.runtimeRoot}: `
        + `${target.isLegacyRoot ? 'it is the long-lived legacy root (charter §3.2; --allow-live-root does not apply to class D)' : rootClass.reason}. `
        + `Use a root inside ~/oak-chain-charter/, or mark a throwaway root with ${DISPOSABLE_MARKER}.`,
      );
    }
    const allowedD = String(options['allow-class'] ?? '').toUpperCase().split(/[,\s]+/).filter(Boolean);
    if (!allowedD.includes('D')) {
      throw new Error(
        `This campaign is risk class D: ${RISK_CLASSES.D}. Confirm the disposable root ${target.runtimeRoot} `
        + '(it may be wiped, corrupted and overloaded) and rerun with --allow-class D.',
      );
    }
    return ['class D', `disposable root (${rootClass.reason})`];
  }
  if (riskClass === 'C' && target.isLegacyRoot) {
    throw new Error(
      `Risk class C (${RISK_CLASSES.C}) never runs on the long-lived legacy root ${target.runtimeRoot} (charter §3.2). `
      + 'Launch a disposable cluster and target it with --runtime-root.',
    );
  }
  const allowed = String(options['allow-class'] ?? '').toUpperCase().split(/[,\s]+/).filter(Boolean);
  if (!allowed.includes(riskClass)) {
    throw new Error(
      `This campaign is risk class ${riskClass}: ${RISK_CLASSES[riskClass]}. `
      + `Confirm the target root ${target.runtimeRoot} and rerun with --allow-class ${riskClass}.`,
    );
  }
  const approvals = [`class ${riskClass}`];
  if (target.isLegacyRoot) {
    if (!flag(options, 'allow-live-root')) {
      throw new Error(
        `${target.runtimeRoot} is the long-lived legacy root, which the charter keeps read-only (§3.2). `
        + 'Rerun with --allow-live-root to approve mutation there, or target a disposable root with --runtime-root.',
      );
    }
    approvals.push('live legacy root');
  }
  return approvals;
}

async function quiet(command, args, options = {}) {
  try {
    const { stdout, stderr } = await run(command, args, { timeout: 10_000, ...options });
    return { ok: true, stderr: String(stderr), stdout: String(stdout) };
  } catch (error) {
    return { error: error.message, ok: false, stderr: String(error.stderr ?? ''), stdout: String(error.stdout ?? '') };
  }
}

async function gitState(dir) {
  const head = await quiet('git', ['-C', dir, 'rev-parse', 'HEAD']);
  if (!head.ok) return { error: 'not a git checkout', path: dir };
  const branch = await quiet('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const status = await quiet('git', ['-C', dir, 'status', '--porcelain']);
  const dirty = status.stdout.split('\n').filter(Boolean);
  return { branch: branch.stdout.trim(), dirtyFiles: dirty.slice(0, 50), dirtyCount: dirty.length, head: head.stdout.trim(), path: dir };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('error', reject).on('data', (chunk) => hash.update(chunk)).on('end', () => resolve(hash.digest('hex')));
  });
}

async function jarState(jarPath, extra = {}) {
  try {
    const info = await stat(jarPath);
    return { ...extra, mtime: info.mtime.toISOString(), mtimeMs: info.mtimeMs, path: jarPath, sha256: await sha256File(jarPath), size: info.size };
  } catch (error) {
    return { ...extra, error: error.code ?? error.message, path: jarPath };
  }
}

// The jar the cluster was launched with: the launch record's OAK_CONSENSUS_JAR override when
// start-cluster.sh recorded one, else the workspace build every member falls back to.
export function launchedJarPath(target) {
  const recorded = target.launch?.OAK_CONSENSUS_JAR;
  if (recorded) return { path: recorded, recordedSha256: target.launch?.OAK_CONSENSUS_JAR_SHA256 || null, source: 'launch record' };
  return { path: path.join(target.oakRoot, 'jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar'), recordedSha256: null, source: 'workspace build' };
}

export async function processState(node) {
  let pid = null;
  try {
    pid = Number(String(await readFile(node.pidFile, 'utf8')).trim()) || null;
  } catch (_error) {
    pid = null;
  }
  const result = { commandNamesStore: false, listenerPids: [], pid, pidFile: node.pidFile, startedAt: null };
  if (pid) {
    const ps = await quiet('ps', ['-o', 'lstart=', '-o', 'command=', '-p', String(pid)]);
    const line = ps.stdout.trim();
    if (line) {
      // lstart is a fixed 24-character date ("Sun Oct  4 08:59:12 2026").
      const started = new Date(line.slice(0, 24));
      result.startedAt = Number.isNaN(started.getTime()) ? null : started.toISOString();
      result.command = line.slice(24).trim().slice(0, 400);
      result.commandNamesStore = line.includes(node.storeDir);
    }
  }
  const lsof = await quiet('lsof', ['-nP', `-iTCP:${node.port}`, '-sTCP:LISTEN', '-t']);
  result.listenerPids = lsof.stdout.split('\n').map((value) => Number(value.trim())).filter(Boolean);
  return result;
}

// Which jackrabbit-oak source the cluster runs. A pinned jar's `<jar>.provenance` sidecar
// ("source=<commit> dirtyFiles=<n> branch=<b>", written when the jar is staged) names the exact
// commit it was built from; without one, fall back to the workspace checkout.
export function parseJarProvenance(text) {
  const fields = Object.fromEntries(String(text ?? '').trim().split(/\s+/).map((pair) => pair.split('=')).filter(([key, value]) => key && value !== undefined));
  if (!/^[0-9a-f]{7,40}$/.test(fields.source ?? '')) return null;
  return { branch: fields.branch ?? null, dirtyCount: Number(fields.dirtyFiles ?? NaN), head: fields.source };
}

async function runtimeSource(target) {
  const { path: jarPath, source } = launchedJarPath(target);
  if (source === 'launch record') {
    try {
      const parsed = parseJarProvenance(await readFile(`${jarPath}.provenance`, 'utf8'));
      if (parsed) return { ...parsed, from: 'jar provenance', path: `${jarPath}.provenance` };
    } catch (_error) {
      // no sidecar: fall through to the checkout
    }
  }
  return { ...(await gitState(path.join(target.oakRoot, 'jackrabbit-oak'))), from: 'workspace checkout' };
}

export async function captureProvenance(target, { env = process.env } = {}) {
  const java = await quiet('java', ['-version']);
  const environment = Object.fromEntries(
    Object.entries(env)
      .filter(([key]) => ENV_PATTERN.test(key) && !SECRET_PATTERN.test(key))
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  return {
    host: {
      arch: os.arch(),
      cpus: os.cpus().length,
      java: (java.stderr || java.stdout).split('\n')[0] || null,
      memoryBytes: os.totalmem(),
      node: process.version,
      os: `${os.type()} ${os.release()}`,
    },
    jar: await (async () => {
      const { path: jarPath, recordedSha256, source } = launchedJarPath(target);
      const state = await jarState(jarPath, { recordedSha256, source });
      return { ...state, matchesLaunchRecord: recordedSha256 && state.sha256 ? state.sha256 === recordedSha256 : null };
    })(),
    repos: {
      jackrabbitOak: await runtimeSource(target),
      oakChainInfra: await gitState(target.repoRoot),
    },
    environment,
  };
}

export function describeTarget(target) {
  return {
    aeronBase: target.aeronBase,
    clusterName: target.clusterName,
    httpBase: target.httpBase,
    isLegacyRoot: target.isLegacyRoot,
    rootClass: target.rootClass ?? null,
    launchRecord: target.launch,
    nodes: target.nodes.map(({ id, port, storeDir, url }) => ({ id, port, storeDir, url })),
    opsPort: target.opsPort,
    pidDir: target.pidDir,
    runtimeRoot: target.runtimeRoot,
    size: target.size,
    sizeSource: target.sizeSource,
    step: target.step,
  };
}
