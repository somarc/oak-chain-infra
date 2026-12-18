// Destructive campaigns (class D): D5 crash windows, R6-03/04/05, B7 backpressure, the abort guard,
// the store operations and the root/class refusals. Everything runs against fakes: an in-memory
// three-member cluster (fixtures/fake-consensus-cluster.mjs: a committed log, each member applying it to its own store, leader-local
// operation status, durability votes, pause/kill/start, Aeron snapshots, queue limits), a fake fault
// controller, fake store operations and a fake resource sampler. No socket is opened, no process is
// signalled, no lifecycle script runs; the fake ports (18990+) are outside every local cluster's range.
// The real store operations are exercised only on temporary directories.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BASE_PORT, consensusCluster as destructiveCluster, PORTS } from '../fixtures/fake-consensus-cluster.mjs';
import { STATUS } from '../src/harness/evidence.mjs';
import { bootstrapPath, pauseLimitMs, refusalLine } from '../src/harness/destructive-scenarios.mjs';
import { createFaultController, FAULT_ACTIONS } from '../src/harness/faults.mjs';
import { evaluateResources, GUARD_DEFAULTS, startGuard } from '../src/harness/guard.mjs';
import { formatSummary, listCampaigns, loadSuite, runCampaign, runSuite } from '../src/harness/index.mjs';
import { createStoreOps, latestServiceSnapshot, parseRecordingLog } from '../src/harness/store-ops.mjs';
import { authorizeRiskClass, classifyRoot, DISPOSABLE_MARKER } from '../src/harness/target.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GIB = 1024 ** 3;

const healthyResources = async (target) => ({
  diskFreeBytes: 500 * GIB, hostMemoryBytes: 16 * GIB, rootBytes: 1_000_000, swapUsedBytes: 0,
  members: target.nodes.map((node) => ({ alive: true, cpuPercent: 5, id: node.id, pid: process.pid, rssBytes: 300 * 1024 ** 2 })),
});

async function withRoot(fn, { marked = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oak-harness-destructive-'));
  if (marked) await writeFile(path.join(root, DISPOSABLE_MARKER), 'throwaway test root\n');
  try {
    return await fn(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

const testEnv = (root) => ({ CLUSTER_RUNTIME_ROOT: root, HOME: os.homedir(), OAK_VALIDATOR_HTTP_BASE_PORT: String(BASE_PORT), OPS_PROXY_PORT: '7' });

async function run(root, cluster, campaign, options = {}, { resources = healthyResources } = {}) {
  const result = await runCampaign(campaign, {
    'allow-class': 'D', 'convergence-seconds': '2', 'election-seconds': '5', 'hold-ms': '150', 'poll-ms': '5', 'recovery-seconds': '10',
    'resolve-seconds': '1', 'stable-seconds': '0', 'terminal-seconds': '5', 'window-poll-ms': '5', ...options,
  }, { env: testEnv(root), exporter: cluster.exporter, faults: cluster.faults, fetchImpl: cluster.fetchImpl, repoRoot, resources, storeOps: cluster.storeOps });
  const tsv = await readFile(path.join(result.dir, 'assertions.tsv'), 'utf8');
  const rows = Object.fromEntries(tsv.trim().split('\n').slice(1).map((line) => {
    const cells = line.split('\t');
    return [`${cells[0]} ${cells[1]}`, cells[5]];
  }));
  const ledger = (await readFile(path.join(result.dir, 'ledger.ndjson'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { dir: result.dir, formatted: formatSummary(result, tsv), ledger, mutations: ledger.filter((row) => row.kind === 'write' || row.kind === 'delete'), result, rows };
}

// ---------------------------------------------------------------------------------------
// Catalogue, root classification and refusals

test('the destructive campaigns are class D, named for their charter rows, and the destructive suite holds them', async () => {
  const byId = Object.fromEntries((await listCampaigns(repoRoot)).map((campaign) => [campaign.id, campaign]));
  for (const [id, scenario, charter] of [
    ['d5-crash-windows', 'crash-windows', ['D5-01', 'D5-02', 'D5-03', 'D5-04', 'D5-05']],
    ['r6-stale-follower-replay', 'stale-follower-replay', ['R6-03']],
    ['r6-empty-follower-bootstrap', 'empty-follower-bootstrap', ['R6-04']],
    ['r6-snapshot-validation', 'snapshot-validation', ['R6-05']],
    ['b7-backpressure', 'backpressure', ['B7-01', 'B7-02', 'B7-03']],
  ]) {
    assert.equal(byId[id]?.riskClass, 'D', id);
    assert.equal(byId[id].scenario, scenario);
    assert.deepEqual(byId[id].charter, charter);
  }
  const { campaigns } = await loadSuite(repoRoot, 'destructive');
  assert.deepEqual(campaigns.filter((campaign) => campaign.riskClass === 'D').map((campaign) => campaign.id).sort(),
    ['b7-backpressure', 'd5-crash-windows', 'r6-empty-follower-bootstrap', 'r6-snapshot-validation', 'r6-stale-follower-replay']);
  assert.equal((await loadSuite(repoRoot, 'rebaseline')).suite.campaigns.length, 13, 'rebaseline unchanged');
});

test('root classification: the live root, protected roots and their ancestors are never disposable; charter roots and marked roots are', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'oak-home-'));
  try {
    await mkdir(path.join(home, 'oak-chain'), { recursive: true });
    assert.equal(classifyRoot(path.join(home, 'oak-chain'), { env: {}, home }).kind, 'protected');
    await writeFile(path.join(home, 'oak-chain', DISPOSABLE_MARKER), '');
    assert.equal(classifyRoot(path.join(home, 'oak-chain'), { env: {}, home }).disposable, false, 'a marker never makes the live root disposable');
    await symlink(path.join(home, 'oak-chain'), path.join(home, 'alias'));
    assert.equal(classifyRoot(path.join(home, 'alias'), { env: {}, home }).kind, 'protected', 'a symlink to the live root is the live root');
    assert.equal(classifyRoot(home, { env: {}, home }).kind, 'ancestor');
    assert.equal(classifyRoot(path.join(home, 'oak-chain-charter', 'd5'), { env: {}, home }).kind, 'charter');
    assert.equal(classifyRoot(path.join(home, 'oak-chain-charter'), { env: {}, home }).disposable, false, 'the charter folder itself is not a root');
    const other = path.join(home, 'scratch');
    await mkdir(other);
    assert.equal(classifyRoot(other, { env: {}, home }).kind, 'unproven');
    await writeFile(path.join(other, DISPOSABLE_MARKER), '');
    assert.equal(classifyRoot(other, { env: {}, home }).kind, 'marked');
    assert.equal(classifyRoot(other, { env: { OAK_PROTECTED_ROOTS: other }, home }).kind, 'protected', 'OAK_PROTECTED_ROOTS wins over the marker');
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test('class D is refused on the live root under any flag, on an unproven root, and without --allow-class D', () => {
  const live = { isLegacyRoot: true, rootClass: { disposable: false, kind: 'protected', reason: 'live' }, runtimeRoot: '/Users/x/oak-chain' };
  for (const options of [{ 'allow-class': 'D' }, { 'allow-class': 'B,C,D', 'allow-live-root': true }]) {
    assert.throws(() => authorizeRiskClass(live, 'D', options), /legacy root.*--allow-live-root does not apply/);
  }
  const unproven = { isLegacyRoot: false, rootClass: { disposable: false, kind: 'unproven', reason: '/tmp/r is neither inside ~/oak-chain-charter/ nor marked' }, runtimeRoot: '/tmp/r' };
  assert.throws(() => authorizeRiskClass(unproven, 'D', { 'allow-class': 'D' }), /disposable runtime root.*neither inside/);
  const marked = { isLegacyRoot: false, rootClass: { disposable: true, kind: 'marked', reason: 'marked disposable' }, runtimeRoot: '/tmp/r' };
  assert.throws(() => authorizeRiskClass(marked, 'D', { 'allow-class': 'B,C' }), /--allow-class D/);
  assert.deepEqual(authorizeRiskClass(marked, 'D', { 'allow-class': 'c,d' }), ['class D', 'disposable root (marked disposable)']);
});

test('a class D campaign or suite on an unmarked root refuses before any request or evidence', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root);
  await assert.rejects(runCampaign('r6-empty-follower-bootstrap', { 'allow-class': 'D' }, {
    env: testEnv(root), exporter: cluster.exporter, faults: cluster.faults, fetchImpl: cluster.fetchImpl, repoRoot, resources: healthyResources, storeOps: cluster.storeOps,
  }), /disposable runtime root/);
  await assert.rejects(runSuite('destructive', { 'allow-class': 'D' }, {
    env: testEnv(root), exporter: cluster.exporter, faults: cluster.faults, fetchImpl: cluster.fetchImpl, repoRoot, resources: healthyResources, storeOps: cluster.storeOps,
  }), /disposable runtime root/);
  assert.equal(cluster.calls.length, 0, 'no request reached the cluster');
  assert.equal(existsSync(path.join(root, 'runs')), false, 'no evidence directory');
  assert.deepEqual(cluster.storeCalls, []);
}, { marked: false }));

test('pause and resume go through member.sh (SIGSTOP/SIGCONT), never with the live-root override', async () => {
  assert.equal(FAULT_ACTIONS.pause.signal, 'SIGSTOP');
  assert.equal(FAULT_ACTIONS.resume.signal, 'SIGCONT');
  const calls = [];
  const nodes = [0, 1, 2].map((id) => ({ id, pidFile: `/tmp/none/validator-${id}.pid`, port: BASE_PORT + 2 * id, storeDir: `/tmp/r/validator-${id}`, url: `http://127.0.0.1:${BASE_PORT + 2 * id}` }));
  const target = { isLegacyRoot: false, lifecycleDir: path.join(repoRoot, 'modes/mock/validators/lifecycle'), logDir: '/tmp/r/logs', nodes, pidDir: '/tmp/r/pids', runtimeRoot: '/tmp/r', size: 3 };
  const previous = process.env.OAK_ALLOW_LIVE_ROOT;
  process.env.OAK_ALLOW_LIVE_ROOT = '1';
  try {
    const controller = createFaultController(target, {
      execFileImpl: (file, args, options, callback) => {
        calls.push({ args, env: options.env, file });
        callback(null, 'ok', '');
      },
    });
    await controller.member('pause', 2);
    await controller.member('resume', 2);
  } finally {
    if (previous === undefined) delete process.env.OAK_ALLOW_LIVE_ROOT;
    else process.env.OAK_ALLOW_LIVE_ROOT = previous;
  }
  assert.deepEqual(calls.map((call) => call.args), [['pause', '2'], ['resume', '2']]);
  assert.ok(calls.every((call) => call.file.endsWith('member.sh') && call.env.OAK_ALLOW_LIVE_ROOT === undefined && call.env.CLUSTER_RUNTIME_ROOT === '/tmp/r'));
  const script = readFileSync(path.join(repoRoot, 'modes/mock/validators/lifecycle/member.sh'), 'utf8');
  assert.match(script, /pause\)\n\s+require_member "\$\{2:-\}"\n\s+signal_member "\$2" STOP/);
  assert.match(script, /pid="\$\(member_pid "\$node"\)"[\s\S]*kill "-\$signal" "\$pid"/, 'only a pid whose command line names this member\'s store is signalled');
});

// ---------------------------------------------------------------------------------------
// The abort guard

test('guard: two leaders in consecutive samples trip it with a named reason', async () => {
  let roles = ['LEADER', 'FOLLOWER', 'FOLLOWER'];
  const http = { request: async (url) => ({ json: { currentRole: roles[PORTS.indexOf(Number(new URL(url).port))] }, status: 200 }) };
  const target = { nodes: PORTS.map((port, id) => ({ id, pidFile: '/nonexistent', url: `http://127.0.0.1:${port}` })), runtimeRoot: '/tmp' };
  const guard = startGuard({ http, sampleResources: healthyResources, target, thresholds: { intervalMs: 10 } });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(guard.tripped(), null);
  roles = ['LEADER', 'LEADER', 'FOLLOWER'];
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(guard.tripped()?.reason, 'two-leaders');
  assert.throws(() => guard.check(), /abort guard tripped: two-leaders/);
  const report = await guard.stop();
  assert.equal(report.trip.reason, 'two-leaders');
  assert.ok(report.resourceSamples >= 1);
});

test('guard: no leader too long, low disk, sustained RSS, swap growth and an unplanned exit each trip it', async () => {
  const http = { request: async () => ({ json: { currentRole: 'FOLLOWER' }, status: 200 }) };
  const target = { nodes: PORTS.map((port, id) => ({ id, pidFile: '/nonexistent', url: `http://127.0.0.1:${port}` })), runtimeRoot: '/tmp' };
  const leaderless = startGuard({ http, sampleResources: healthyResources, target, thresholds: { intervalMs: 10, noLeaderMs: 50 } });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal((await leaderless.stop()).trip?.reason, 'no-leader');

  const t = { ...GUARD_DEFAULTS, processDeath: true };
  const sample = (extra = {}) => ({ diskFreeBytes: 500 * GIB, hostMemoryBytes: 16 * GIB, members: [{ alive: true, cpuPercent: 10, id: 0, pid: 7, rssBytes: GIB }], rootBytes: GIB, swapUsedBytes: 0, ...extra });
  assert.equal(evaluateResources(sample({ diskFreeBytes: 5 * GIB }), {}, t, 0)?.reason, 'disk-free');
  const growth = {};
  assert.equal(evaluateResources(sample(), growth, t, 0), null);
  assert.equal(evaluateResources(sample({ rootBytes: 7 * GIB }), growth, t, 1_000)?.reason, 'root-growth');
  const rss = {};
  const heavy = sample({ members: [{ alive: true, cpuPercent: 10, id: 0, pid: 7, rssBytes: 8 * GIB }] });
  assert.equal(evaluateResources(heavy, rss, t, 0), null, 'a short burst is tolerated');
  assert.equal(evaluateResources(heavy, rss, t, 119_000), null);
  assert.equal(evaluateResources(heavy, rss, t, 121_000)?.reason, 'rss');
  const swap = {};
  assert.equal(evaluateResources(sample({ swapUsedBytes: 0 }), swap, t, 0), null);
  assert.equal(evaluateResources(sample({ swapUsedBytes: 2 * GIB }), swap, t, 60_000)?.reason, 'swap');
  assert.equal(evaluateResources(sample({ members: [{ alive: false, id: 0, pid: 7 }] }), { pids: { 0: 7 } }, t, 0)?.reason, 'validator-exit');
  assert.equal(evaluateResources(sample({ members: [{ alive: true, id: 0, pid: 8 }] }), { pids: { 0: 7 } }, t, 0)?.reason, 'validator-exit');
});

// ---------------------------------------------------------------------------------------
// Real store operations, on temporary directories only

function storeTarget(root) {
  return {
    home: os.homedir(), isLegacyRoot: false, launch: {}, nodes: PORTS.map((port, id) => ({ id, pidFile: path.join(root, 'pids', `validator-${id}.pid`), port, storeDir: path.join(root, `validator-${id}`), url: `http://127.0.0.1:${port}` })),
    oakRoot: root, runtimeRoot: root,
  };
}

async function seedStore(root, id) {
  const dir = path.join(root, `validator-${id}`);
  await mkdir(path.join(dir, `aeron-cluster-node-${id}`, 'archive'), { recursive: true });
  await mkdir(path.join(dir, `aeron-cluster-node-${id}`, 'cluster'), { recursive: true });
  await mkdir(path.join(dir, 'segmentstore'), { recursive: true });
  await mkdir(path.join(dir, 'config'), { recursive: true });
  await writeFile(path.join(dir, 'segmentstore', 'data00000a.tar'), 'x'.repeat(4_096));
  await writeFile(path.join(dir, 'config', 'queue.cfg.json'), '{}');
  await writeFile(path.join(dir, 'validator-keystore.properties'), 'walletAddress=0xabc\n');
  await writeFile(path.join(dir, `aeron-cluster-node-${id}`, 'archive', '0-0.rec'), 'L'.repeat(8_192));
  await writeFile(path.join(dir, `aeron-cluster-node-${id}`, 'archive', '3-0.rec'), 'S'.repeat(8_192));
  await writeFile(path.join(dir, `aeron-cluster-node-${id}`, 'archive', '3-65536.rec'), 'S'.repeat(8_192));
  return dir;
}

const RECORDING_LOG = `RecordingLog{entries=[
  Entry{recordingId=0, leadershipTermId=0, termBaseLogPosition=0, logPosition=-1, timestamp=1, serviceId=-1, type=TERM, isValid=true, entryIndex=0},
  Entry{recordingId=1, leadershipTermId=0, termBaseLogPosition=0, logPosition=2048, timestamp=2, serviceId=0, type=SNAPSHOT, isValid=true, entryIndex=1},
  Entry{recordingId=2, leadershipTermId=0, termBaseLogPosition=0, logPosition=2048, timestamp=2, serviceId=-1, type=SNAPSHOT, isValid=true, entryIndex=2},
  Entry{recordingId=3, leadershipTermId=0, termBaseLogPosition=0, logPosition=4096, timestamp=3, serviceId=0, type=SNAPSHOT, isValid=true, entryIndex=3},
  Entry{recordingId=4, leadershipTermId=0, termBaseLogPosition=0, logPosition=8192, timestamp=4, serviceId=0, type=SNAPSHOT, isValid=false, entryIndex=5}
]}`;

test('recording-log parsing picks the latest valid service snapshot', () => {
  const entries = parseRecordingLog(RECORDING_LOG);
  assert.equal(entries.length, 5);
  assert.deepEqual(latestServiceSnapshot(entries), { entryIndex: 3, isValid: true, leadershipTermId: 0, logPosition: 4_096, recordingId: 3, serviceId: 0, type: 'SNAPSHOT' });
  assert.equal(latestServiceSnapshot(parseRecordingLog('Entry{recordingId=1, serviceId=0, type=1, isValid=true, logPosition=5, entryIndex=0}')).recordingId, 1, 'numeric type form');
  assert.equal(latestServiceSnapshot([]), null);
});

test('store ops: wipe erases a stopped member except its keystore, only on a disposable root and never through a symlink', async () => withRoot(async (root) => {
  const target = storeTarget(root);
  await seedStore(root, 2);
  const ops = createStoreOps(target, { env: {} });
  const wiped = await ops.wipe(2);
  assert.deepEqual(wiped.kept, ['validator-keystore.properties']);
  assert.deepEqual(wiped.removed.sort(), ['aeron-cluster-node-2', 'config', 'segmentstore']);
  assert.equal(wiped.after.count, 1);
  assert.equal(readFileSync(path.join(root, 'validator-2', 'validator-keystore.properties'), 'utf8'), 'walletAddress=0xabc\n');

  // A member whose pid file names a live process is running: refused, nothing removed.
  await seedStore(root, 1);
  await mkdir(path.join(root, 'pids'), { recursive: true });
  await writeFile(path.join(root, 'pids', 'validator-1.pid'), String(process.pid));
  await assert.rejects(ops.wipe(1), /is running/);
  assert.ok(existsSync(path.join(root, 'validator-1', 'segmentstore', 'data00000a.tar')));

  // validator-0 pointing outside the root is refused.
  const outside = await mkdtemp(path.join(os.tmpdir(), 'oak-outside-'));
  try {
    await writeFile(path.join(outside, 'precious'), 'keep');
    await symlink(outside, path.join(root, 'validator-0'));
    await assert.rejects(ops.wipe(0), /outside/);
    assert.ok(existsSync(path.join(outside, 'precious')));
  } finally {
    await rm(outside, { force: true, recursive: true });
  }
}));

test('store ops: refused on a root that is not disposable', async () => withRoot(async (root) => {
  await seedStore(root, 2);
  const ops = createStoreOps(storeTarget(root), { env: {} });
  await assert.rejects(ops.wipe(2), /not a disposable root/);
  await assert.rejects(ops.corruptSnapshot(2), /not a disposable root/);
  assert.ok(existsSync(path.join(root, 'validator-2', 'segmentstore', 'data00000a.tar')));
}, { marked: false }));

test('store ops: the latest service snapshot\'s first segment is truncated; the log recording is untouched', async () => withRoot(async (root) => {
  const target = storeTarget(root);
  await seedStore(root, 2);
  const seen = [];
  const execFileImpl = (command, args, options, callback) => {
    seen.push([command, ...args]);
    callback(null, RECORDING_LOG, '');
  };
  const ops = createStoreOps(target, { env: {}, execFileImpl });
  const result = await ops.corruptSnapshot(2, { bytes: 96, mode: 'truncate' });
  assert.equal(result.snapshot.recordingId, 3);
  assert.equal(path.basename(result.corrupted.file), '3-0.rec', 'the first segment, by base position');
  assert.equal((await stat(path.join(root, 'validator-2', 'aeron-cluster-node-2', 'archive', '3-0.rec'))).size, 96);
  assert.equal((await stat(path.join(root, 'validator-2', 'aeron-cluster-node-2', 'archive', '3-65536.rec'))).size, 8_192);
  assert.equal((await stat(path.join(root, 'validator-2', 'aeron-cluster-node-2', 'archive', '0-0.rec'))).size, 8_192);
  assert.notEqual(result.corrupted.before.sha256, result.corrupted.after.sha256);
  assert.equal(seen[0][1], '--add-opens=java.base/jdk.internal.misc=ALL-UNNAMED', 'ClusterTool runs with the JVM flag the validators use');
  assert.deepEqual(seen[0].slice(2, 4), ['-cp', path.join(root, 'jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar')]);
  assert.deepEqual(seen[0].slice(4), ['io.aeron.cluster.ClusterTool', path.join(await import('node:fs/promises').then((fs) => fs.realpath(root)), 'validator-2', 'aeron-cluster-node-2', 'cluster'), 'recording-log']);
}));

test('log readers: bootstrap path and refusal line', () => {
  assert.equal(bootstrapPath('… Snapshot: none\nStarting fresh (no snapshot)'), 'log-replay');
  assert.equal(bootstrapPath('Aeron Cluster service starting - Dir: x, Role: FOLLOWER, Snapshot: present\nSnapshot loaded: …'), 'snapshot');
  assert.equal(bootstrapPath('ERROR … Oak store is behind the Aeron snapshot: store applied …'), 'refused');
  assert.equal(bootstrapPath('nothing'), 'unknown');
  assert.match(refusalLine('INFO a\nERROR AeronConsensusEngine - Snapshot load failed - cannot start\n'), /Snapshot load failed/);
  assert.equal(refusalLine('INFO only'), null);
});

// ---------------------------------------------------------------------------------------
// D5 crash windows

test('d5-crash-windows passes: each window is hit, resolved as the window demands, resent with one effect, and converges', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root, { voteDelayMs: 400 });
  const { dir, formatted, result, rows } = await run(root, cluster, 'd5-crash-windows');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  for (const [sid, name] of [['D5-01', 'post-202'], ['D5-02', 'processing'], ['D5-03', 'durability-pending'], ['D5-04', 'post-commit']]) {
    assert.equal(rows[`${sid} ${name}.window-reached`], 'PASS', name);
    assert.equal(rows[`${sid} ${name}.resolved`], 'PASS', name);
    assert.equal(rows[`D5-05 ${name}.one-effect`], 'PASS', name);
  }
  const pauses = Object.entries(rows).filter(([key]) => key.startsWith('D5-02 processing.pause-'));
  assert.equal(pauses.length, 2, 'both followers paused before the submit');
  assert.ok(pauses.every(([, status]) => status === 'PASS'));
  assert.equal(rows['D5-05 processing.retry'], 'PASS', 'the never-committed proposal commits on its resend');
  assert.equal(rows['D5-04 restart-all.survives'], 'PASS');
  assert.equal(rows['D5-05 history.committed-once'], 'PASS');
  assert.equal(rows['D5-05 digest.final'], 'PASS');
  assert.equal(rows['D5 guard.no-abort'], 'PASS');
  const processing = JSON.parse(await readFile(path.join(dir, 'windows', 'D5-02-processing.json'), 'utf8'));
  assert.equal(processing.state, 'ABSENT');
  assert.ok(processing.timeline.some((entry) => entry.event === 'window.held'));
  const pending = JSON.parse(await readFile(path.join(dir, 'windows', 'D5-03-durability-pending.json'), 'utf8'));
  assert.equal(pending.state, 'APPLIED', 'applied on the leader before the crash: it survives');
  assert.ok(pending.held.views.some((view) => view.onHead && view.durabilityState === 'PENDING'));
  assert.deepEqual(cluster.faultLog.filter((entry) => entry.startsWith('pause')).length, 4, 'processing pauses two followers, durability-pending two');
}));

test('d5-crash-windows fails when a write commits without a quorum, and when a committed write is lost with the leader', async () => {
  await withRoot(async (root) => {
    const { result, rows } = await run(root, destructiveCluster(root, { commitWithoutQuorum: true, voteDelayMs: 400 }), 'd5-crash-windows', { windows: 'processing' });
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['D5-02 processing.window-reached'], 'FAIL', 'the leader applied with both followers paused');
    assert.equal(rows['D5-02 processing.resolved'], 'PASS', 'either outcome is legal once the followers resume; the commit without quorum is caught by window-reached');
  });
  await withRoot(async (root) => {
    const { result, rows } = await run(root, destructiveCluster(root, { loseCommittedOnCrash: true }), 'd5-crash-windows', { windows: 'post-commit' });
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['D5-04 post-commit.window-reached'], 'PASS');
    assert.equal(rows['D5-04 post-commit.resolved'], 'FAIL');
    assert.equal(rows['D5-04 post-commit.no-premature-commit'], 'FAIL', 'reported COMMITTED, then gone');
  });
});

test('d5-crash-windows D5-02: a leader that checks quorum first refuses the write with a governed 503; no operation, no effect, digest unchanged', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root, { refuseWithoutQuorum: true, voteDelayMs: 400 });
  const { dir, formatted, result, rows } = await run(root, cluster, 'd5-crash-windows', { windows: 'processing' });
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  for (const row of ['processing.refused-without-quorum', 'processing.no-operation', 'processing.digest-unchanged', 'processing.pause-1', 'processing.pause-2', 'processing.resume-1', 'processing.resume-2']) {
    assert.equal(rows[`D5-02 ${row}`], 'PASS', row);
  }
  assert.equal(rows['D5-02 processing.window-reached'], 'UNKNOWN', 'recorded as a diagnostic: the window cannot be opened this way');
  assert.equal(rows['D5-05 history.rejected-no-effect'], 'PASS');
  assert.equal(rows['D5-02 member-0.kill'], undefined, 'no crash after a refusal');
  assert.ok(!cluster.faultLog.some((entry) => entry.startsWith('kill')));
  const record = JSON.parse(await readFile(path.join(dir, 'windows', 'D5-02-processing.json'), 'utf8'));
  assert.equal(record.state, 'REFUSED');
  assert.equal(record.refusal.code, 'service_unavailable');
}));

test('d5-crash-windows D5-02 fails when the no-quorum refusal names no code', async () => withRoot(async (root) => {
  const { result, rows } = await run(root, destructiveCluster(root, { refuseWithoutQuorum: 'uncoded', voteDelayMs: 400 }), 'd5-crash-windows', { windows: 'processing' });
  assert.equal(rows['D5-02 processing.refused-without-quorum'], 'FAIL');
  assert.equal(result.summary.status, STATUS.FAIL);
}));

test('crash-window pauses are capped under Aeron\'s 10 s service interval; every follower is released at once and stays stopped within the budget', async () => {
  assert.equal(pauseLimitMs({}), 6_000);
  assert.equal(pauseLimitMs({ pauseLimitSeconds: 9 }), 9_000);
  assert.throws(() => pauseLimitMs({ pauseLimitSeconds: 9.5 }), /must stay under 9s/);
  await withRoot(async (root) => {
    const cluster = destructiveCluster(root);
    const { formatted, result } = await run(root, cluster, 'd5-crash-windows', { 'pause-limit-seconds': '12', windows: 'durability-pending' });
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.match(formatted, /pauseLimitSeconds is 12/);
    assert.equal(cluster.calls.length, 0, 'refused before any request');
  });
  await withRoot(async (root) => {
    const cluster = destructiveCluster(root, { refuseWithoutQuorum: true, voteDelayMs: 400 });
    const { dir, formatted, result, rows } = await run(root, cluster, 'd5-crash-windows', { windows: 'durability-pending' });
    assert.equal(result.summary.status, STATUS.PASS, formatted);
    assert.equal(rows['D5-03 durability-pending.window-reached'], 'PASS');
    const record = JSON.parse(await readFile(path.join(dir, 'windows', 'D5-03-durability-pending.json'), 'utf8'));
    const resumes = record.timeline.filter((entry) => entry.event === 'resume');
    assert.equal(resumes.length, 2);
    assert.ok(resumes.every((entry) => entry.pausedMs <= 6_000 && entry.survived), JSON.stringify(resumes));
    const kill = record.timeline.findIndex((entry) => entry.event === 'kill.begin');
    const end = record.timeline.findIndex((entry) => entry.event === 'kill.end');
    assert.ok(record.timeline.slice(kill, end).filter((entry) => entry.event === 'resume').length === 2, 'both followers resumed right after the kill, before the down check');
  });
});

test('d5-crash-windows: a follower that fail-stops on resume is recorded, restarted like a supervisor, and the cluster settles for the next campaign', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root, { failStopAfterMs: 100, refuseWithoutQuorum: true, voteDelayMs: 400 });
  const { formatted, rows } = await run(root, cluster, 'd5-crash-windows', { windows: 'durability-pending' });
  const failed = Object.entries(rows).filter(([key, status]) => /durability-pending\.resume-/.test(key) && status === 'FAIL');
  assert.ok(failed.length >= 1, formatted);
  assert.ok(cluster.faultLog.filter((entry) => entry.startsWith('start')).length >= 2, 'the old leader and the fail-stopped follower were started');
  assert.equal(rows['D5-03 settled.durability-pending.after-recovery'], 'PASS', formatted);
  assert.equal(rows['D5-05 settled.final'], 'PASS');
  assert.ok(cluster.members.every((member) => member.up && !member.paused), 'every member up for the post-campaign settle');
}));

// ---------------------------------------------------------------------------------------
// R6-03 / R6-04 / R6-05

test('r6-stale-follower-replay passes: the stopped follower replays the writes and deletes it missed', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root);
  const { formatted, mutations, result, rows } = await run(root, cluster, 'r6-stale-follower-replay');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(mutations.length, 2 + 12 + 3);
  assert.equal(rows['R6-03 catch-up'], 'PASS');
  assert.equal(rows['R6-03 history.members-agree'], 'PASS');
  assert.equal(rows['R6-03 digest.after-catch-up'], 'PASS');
  assert.deepEqual(cluster.faultLog, ['stop 2', 'start 2']);
}));

test('r6-stale-follower-replay fails when the replay skips deletes', async () => withRoot(async (root) => {
  const { result, rows } = await run(root, destructiveCluster(root, { skipDeletesOn: 2 }), 'r6-stale-follower-replay', { writes: '6', deletes: '2' });
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['R6-03 catch-up'], 'FAIL');
  assert.equal(rows['R6-03 digest.after-catch-up'], 'FAIL');
}));

test('r6-empty-follower-bootstrap passes: the erased follower bootstraps by log replay to the identical state', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root);
  const { dir, formatted, result, rows } = await run(root, cluster, 'r6-empty-follower-bootstrap');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(rows['R6-04 store.wiped'], 'PASS');
  assert.equal(rows['R6-04 bootstrap.path'], 'PASS');
  assert.equal(JSON.parse(await readFile(path.join(dir, 'store', 'R6-04-bootstrap.json'), 'utf8')).path, 'log-replay');
  assert.equal(rows['R6-04 history.model'], 'PASS', 'deletes preserved on the bootstrapped member');
  assert.equal(rows['R6-04 digest.after-bootstrap'], 'PASS');
  assert.deepEqual(cluster.storeCalls, ['wipe 2'], 'only the stopped follower is erased');
  assert.deepEqual(cluster.faultLog, ['stop 2', 'start 2']);
}));

test('r6-empty-follower-bootstrap fails when the bootstrap loses deletes', async () => withRoot(async (root) => {
  const { result, rows } = await run(root, destructiveCluster(root, { bootstrapDropsDeletes: true }), 'r6-empty-follower-bootstrap');
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['R6-04 history.model'], 'FAIL');
  assert.equal(rows['R6-04 digest.after-bootstrap'], 'FAIL');
}));

test('r6-snapshot-validation passes when the member refuses the corrupted snapshot with a clear error (then is repaired as cleanup)', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root, { corruptStart: 'refuse', snapshotEvery: 4 });
  const { dir, formatted, result, rows } = await run(root, cluster, 'r6-snapshot-validation');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(rows['R6-05 snapshot.taken'], 'PASS');
  assert.equal(rows['R6-05 snapshot.corrupted'], 'PASS');
  assert.equal(rows['R6-05 restore.clear-verdict'], 'PASS');
  const restore = JSON.parse(await readFile(path.join(dir, 'store', 'R6-05-restore.json'), 'utf8'));
  assert.equal(restore.verdict, 'refused');
  assert.match(restore.error, /Snapshot load failed/);
  assert.equal(rows['R6-05 cleanup.repaired'], 'PASS');
  assert.deepEqual(cluster.storeCalls, ['corrupt 2', 'wipe 2']);
}));

test('r6-snapshot-validation passes when the member recovers to the identical state, and fails on silent divergence', async () => {
  await withRoot(async (root) => {
    const { formatted, result, rows } = await run(root, destructiveCluster(root, { corruptStart: 'recover', snapshotEvery: 4 }), 'r6-snapshot-validation');
    assert.equal(result.summary.status, STATUS.PASS, formatted);
    assert.equal(rows['R6-05 restore.no-silent-divergence'], 'PASS');
  });
  await withRoot(async (root) => {
    const { result, rows } = await run(root, destructiveCluster(root, { corruptStart: 'diverge', snapshotEvery: 4 }), 'r6-snapshot-validation');
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['R6-05 restore.clear-verdict'], 'PASS', 'it started');
    assert.equal(rows['R6-05 restore.no-silent-divergence'], 'FAIL');
  });
});

test('r6-snapshot-validation is UNKNOWN and corrupts nothing when no snapshot was taken', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root, { snapshotEvery: 0 });
  const { result, rows } = await run(root, cluster, 'r6-snapshot-validation', { 'snapshot-writes': '5' });
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['R6-05 snapshot.taken'], 'UNKNOWN');
  assert.deepEqual(cluster.storeCalls, []);
  assert.deepEqual(cluster.faultLog, []);
}));

// ---------------------------------------------------------------------------------------
// B7 backpressure

const B7 = { attempts: '60', 'concurrency-per-client': '4', 'drain-seconds': '5' };

test('b7-backpressure passes: governed 503s under small limits, every accepted write ends, queues drain, state converges', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root, { commitSpacingMs: 15, hardCap: 8 });
  const { dir, formatted, mutations, result, rows } = await run(root, cluster, 'b7-backpressure', B7);
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(mutations.length, 60);
  assert.equal(new Set(mutations.map((row) => row.wallet)).size, 2, 'two clients');
  assert.equal(rows['B7-01 limits.small'], 'PASS');
  assert.equal(rows['B7-01 overload.governed'], 'PASS');
  assert.equal(rows['B7-01 overload.reached'], 'PASS');
  assert.equal(rows['B7-02 accepted.terminal'], 'PASS');
  assert.equal(rows['B7-02 queues.baseline'], 'PASS');
  assert.equal(rows['B7-02 history.rejected-no-effect'], 'PASS');
  assert.equal(rows['B7-03 state-proof'], 'PASS');
  assert.equal(rows['B7-03 accounting.matches'], 'PASS');
  const answers = JSON.parse(await readFile(path.join(dir, 'queue', 'B7-answers.json'), 'utf8'));
  assert.ok(answers.byAnswer['503 queue_overloaded'] > 0 && answers.byAnswer['202'] > 0, JSON.stringify(answers.byAnswer));
}));

test('b7-backpressure fails on an ungoverned 500 and on a queue that never drains', async () => {
  await withRoot(async (root) => {
    const { result, rows } = await run(root, destructiveCluster(root, { commitSpacingMs: 15, generic500: true, hardCap: 8 }), 'b7-backpressure', B7);
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['B7-01 overload.governed'], 'FAIL');
  });
  await withRoot(async (root) => {
    const { result, rows } = await run(root, destructiveCluster(root, { commitSpacingMs: 15, hardCap: 8, stuckQueue: true }), 'b7-backpressure', { ...B7, 'drain-seconds': '2' });
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['B7-02 queues.baseline'], 'FAIL');
  });
});

test('b7-backpressure refuses to load a cluster running default limits', async () => withRoot(async (root) => {
  const cluster = destructiveCluster(root, { limits: { backpressure: 30_000, hard: 20_000, maxPending: 10_000, spill: 2 * GIB } });
  const { mutations, result, rows } = await run(root, cluster, 'b7-backpressure', B7);
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['B7-01 limits.small'], 'FAIL');
  assert.equal(mutations.length, 0, 'no traffic against default limits');
}));

test('b7-backpressure stops at once with a clear verdict when the abort guard trips', async () => withRoot(async (root) => {
  const lowDisk = async (target) => ({ ...(await healthyResources(target)), diskFreeBytes: 2 * GIB });
  const { mutations, result, rows } = await run(root, destructiveCluster(root, { commitSpacingMs: 15, hardCap: 8 }), 'b7-backpressure', B7, { resources: lowDisk });
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['B7 guard.no-abort'], 'FAIL');
  assert.equal(mutations.length, 0, 'the generator never started');
  const guardReport = JSON.parse(await readFile(path.join(result.dir, 'guard', 'B7.json'), 'utf8'));
  assert.equal(guardReport.trip.reason, 'disk-free');
}));
