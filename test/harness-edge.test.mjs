// Edge campaigns (E0 calibration, E1 throughput knee, E2 hot wallet): the pure decisions of load.mjs
// (budget, wallet choice, pacing, percentiles, knee, attribution), the model check, and every campaign
// run end to end against the in-memory three-member cluster (fixtures/fake-consensus-cluster.mjs) with
// a fake resource sampler. No socket is opened and no process is signalled; the fake ports (18990+)
// are outside every local cluster's range.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BASE_PORT, consensusCluster } from '../fixtures/fake-consensus-cluster.mjs';
import { OUTCOME } from '../src/harness/client.mjs';
import { edgeGuard, edgePlan, firstLogMatch, modelCheck } from '../src/harness/edge-scenarios.mjs';
import { listCampaigns, runCampaign } from '../src/harness/index.mjs';
import {
  attribute, EDGE_BUDGET, flushFit, historyWindow, kneeVerdict, latencySummary, payload, percentile, prng, requireEdgeBudget, requireHistoryBudget, runPaced, slopePerSecond, stepStats,
  walletChooser,
} from '../src/harness/load.mjs';
import { DISPOSABLE_MARKER } from '../src/harness/target.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GIB = 1024 ** 3;

// ---------------------------------------------------------------------------------------
// Budget and plan

test('the edge budget refuses a ladder beyond the Mac-safe ceilings and accepts the campaign defaults', () => {
  const ok = { inFlight: 64, messageBytes: 128, rates: [25, 50, 100, 200, 400], stepSeconds: 60, wallets: 128 };
  assert.equal(requireEdgeBudget(ok), 46_500);
  assert.throws(() => requireEdgeBudget({ ...ok, rates: [401] }), /rate \(writes\/s\) is 401/);
  assert.throws(() => requireEdgeBudget({ ...ok, inFlight: 65 }), /in-flight cap is 65/);
  assert.throws(() => requireEdgeBudget({ ...ok, rates: Array(9).fill(10) }), /steps is 9/);
  assert.throws(() => requireEdgeBudget({ ...ok, messageBytes: EDGE_BUDGET.maxMessageBytes + 1 }), /messageBytes/);
  assert.throws(() => requireEdgeBudget({ ...ok, wallets: 1_001 }), /wallets is 1001/);
  assert.throws(() => requireEdgeBudget({ ...ok, rates: [400, 400, 400], stepSeconds: 120 }), /planned attempts is 144000/);
  assert.throws(() => requireEdgeBudget({ ...ok, rates: [] }), /rates must be positive/);
  assert.equal(edgePlan({}).rates[0], 25);
});

test('edgeGuard is tighter than the charter defaults: 6 GiB combined RSS, 60 s sustain, 20 GiB free disk, validator exit', () => {
  const guard = edgeGuard({}, 48 * GIB);
  assert.equal(guard.rssMaxFraction, 0.125);
  assert.equal(guard.rssSustainMs, 60_000);
  assert.equal(guard.cpuSustainMs, 60_000);
  assert.equal(guard.diskFreeMinBytes, 20 * GIB);
  assert.equal(guard.processDeath, true);
  assert.equal(edgeGuard({ rssMaxGiB: 3 }, 48 * GIB).rssMaxFraction, 0.0625);
  assert.equal(edgeGuard({ guard: { diskFreeMinBytes: 1 } }, 48 * GIB).diskFreeMinBytes, 1);
});

// ---------------------------------------------------------------------------------------
// Workload

test('wallet choice: hot sends everything to one wallet, uniform covers all, zipf favours the first', () => {
  const hot = walletChooser(prng('h'), 50, 'hot');
  assert.ok(Array.from({ length: 100 }, hot).every((index) => index === 0));
  const uniform = walletChooser(prng('u'), 10, 'uniform');
  assert.equal(new Set(Array.from({ length: 500 }, uniform)).size, 10);
  const zipf = walletChooser(prng('z'), 100, 'zipf:1.2');
  const counts = new Array(100).fill(0);
  for (let i = 0; i < 5_000; i += 1) counts[zipf()] += 1;
  assert.ok(counts[0] > counts[10] && counts[10] > counts[90], counts.slice(0, 12).join(','));
  assert.throws(() => walletChooser(prng('x'), 10, 'pareto'), /unknown wallet distribution/);
});

test('payload is exactly the asked size, led by its label', () => {
  const random = prng('p');
  assert.equal(payload(random, 128, 'edge E1@25 7').length, 128);
  assert.ok(payload(random, 128, 'edge E1@25 7').startsWith('edge E1@25 7 '));
  assert.equal(payload(random, 4, 'longer label'), 'long');
});

// A virtual clock: only runPaced's sleep advances it.
function virtualClock() {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms;
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

test('runPaced offers attempts on schedule and counts client-bound slots when answers are slow', async () => {
  const fast = virtualClock();
  const quick = await runPaced({ maxInFlight: 4, now: fast.now, rate: 10, seconds: 2, send: () => Promise.resolve(), sleep: fast.sleep });
  assert.deepEqual({ clientBound: quick.clientBound, offered: quick.offered, sent: quick.sent }, { clientBound: 0, offered: 20, sent: 20 });

  // Each answer takes 100 ms of real time, while the ten virtual slots pass in microseconds: two in
  // flight, the other eight slots are client-bound.
  const slow = virtualClock();
  const bound = await runPaced({ maxInFlight: 2, now: slow.now, rate: 10, seconds: 1, send: () => new Promise((resolve) => setTimeout(resolve, 100)), sleep: slow.sleep });
  assert.deepEqual({ clientBound: bound.clientBound, offered: bound.offered, sent: bound.sent }, { clientBound: 8, offered: 10, sent: 2 });

  let calls = 0;
  const stopping = virtualClock();
  const stopped = await runPaced({ maxInFlight: 4, now: stopping.now, rate: 10, seconds: 2, send: () => Promise.resolve(), shouldStop: () => calls++ >= 5, sleep: stopping.sleep });
  assert.equal(stopped.stoppedEarly, true);
  assert.equal(stopped.sent, 5);
});

// ---------------------------------------------------------------------------------------
// Statistics, knee and attribution

test('percentiles, latency summary and slope', () => {
  const sorted = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(sorted, 50), 50);
  assert.equal(percentile(sorted, 95), 95);
  assert.equal(percentile(sorted, 99), 99);
  assert.equal(percentile([], 50), null);
  assert.deepEqual(latencySummary([3, 1, 2, NaN]), { count: 3, max: 3, p50: 2, p95: 3, p99: 3 });
  assert.equal(Math.round(slopePerSecond([{ t: 0, v: 0 }, { t: 1_000, v: 5 }, { t: 2_000, v: 10 }])), 5);
  assert.equal(slopePerSecond([{ t: 0, v: 1 }]), null);
});

const attempt = (status, extra = {}) => ({ answeredAt: 20, errorCode: status === 202 ? null : (status === 503 ? 'queue_overloaded' : null), httpStatus: status, invokedAt: 10, ...extra });

test('stepStats classifies answers and measures accepted, committed and pending trend', () => {
  const attempts = [...Array(90).fill(0).map(() => attempt(202, { commitMs: 300 })), ...Array(10).fill(0).map(() => attempt(503))];
  const samples = Array.from({ length: 31 }, (_, i) => ({ finalized: i * 9, pending: 2, t: i * 1_000 }));
  const stats = stepStats({ attempts, rate: 100, run: { clientBound: 0, elapsedMs: 1_000, offered: 100 }, samples, seconds: 1 });
  assert.equal(stats.accepted, 90);
  assert.equal(stats.governed, 10);
  assert.equal(stats.codes['503 queue_overloaded'], 10);
  assert.equal(stats.committedRate, 9);
  assert.equal(stats.commitLatencyMs.p95, 300);
  assert.equal(Math.round(stats.pendingSlope), 0);
});

const healthyStats = () => ({
  acceptedRate: 100, answerLatencyMs: { p95: 20 }, clientBound: 0, codes: {}, commitLatencyMs: { p95: 400 }, committedRate: 99, governed: 0, offered: 100,
  offeredRate: 100, other: 0, pendingSlope: 0.5, sent: 100, transport: 0,
});

test('kneeVerdict names every reason a step is unhealthy', () => {
  assert.deepEqual(kneeVerdict(healthyStats()), { healthy: true, reasons: [] });
  const kinds = (patch) => kneeVerdict({ ...healthyStats(), ...patch }).reasons.map((reason) => reason.kind);
  assert.deepEqual(kinds({ codes: { '503 queue_overloaded': 6 }, governed: 6 }), ['refusals']);
  assert.deepEqual(kinds({ commitLatencyMs: { p95: 12_000 } }), ['commit-latency']);
  assert.deepEqual(kinds({ committedRate: 60, pendingSlope: 30 }), ['backlog-growing']);
  assert.deepEqual(kinds({ committedRate: 98, pendingSlope: 30 }), [], 'a growing backlog that still commits at the accepted rate is a transient, not a knee');
  assert.deepEqual(kinds({ clientBound: 5 }), ['client-bound']);
  assert.deepEqual(kinds({ codes: { '500': 1 }, other: 1 }), ['errors']);
  assert.deepEqual(kinds({ transport: 2 }), ['errors']);
});

test('attribute names the stage whose gauge crossed the threshold first', () => {
  const samples = [
    { gauges: { backpressurePendingCount: 10, unverifiedQueueSize: 0 }, t: 0 },
    { gauges: { backpressurePendingCount: 80, unverifiedQueueSize: 5 }, t: 1_000 },
    { gauges: { backpressurePendingCount: 300, unverifiedQueueSize: 90 }, t: 2_000 },
  ];
  const result = attribute(samples, { threshold: 50 });
  assert.equal(result.first.gauge, 'backpressurePendingCount');
  assert.equal(result.first.peak, 300);
  assert.equal(attribute([{ gauges: { pendingCount: 5 }, t: 0 }], { threshold: 50 }).first, null);
  // A flush buffer is judged against its own batch size, not the proposal threshold (E0 live: 81 changes at 20 writes/s).
  const flushing = [{ gauges: { persistencePendingChanges: 81 }, t: 0 }, { gauges: { persistencePendingChanges: 600 }, t: 1_000 }];
  assert.equal(attribute(flushing.slice(0, 1), { threshold: 40, thresholds: { persistencePendingChanges: 500 } }).first, null);
  assert.equal(attribute(flushing, { threshold: 40, thresholds: { persistencePendingChanges: 500 } }).first.gauge, 'persistencePendingChanges');
});

// ---------------------------------------------------------------------------------------
// History (E6)

test('the history budget bounds duration, windows and the whole run\'s attempts', () => {
  assert.deepEqual(requireHistoryBudget({ durationSeconds: 720, inFlight: 64, messageBytes: 128, rate: 60, wallets: 128, windowSeconds: 60 }), { attempts: 43_200, windows: 12 });
  assert.throws(() => requireHistoryBudget({ durationSeconds: 720, inFlight: 64, messageBytes: 128, rate: 100, wallets: 128, windowSeconds: 60 }), /planned attempts is 72000/);
  assert.throws(() => requireHistoryBudget({ durationSeconds: 1_200, inFlight: 64, messageBytes: 128, rate: 10, wallets: 128, windowSeconds: 60 }), /durationSeconds is 1200/);
  assert.throws(() => requireHistoryBudget({ durationSeconds: 600, inFlight: 64, messageBytes: 128, rate: 10, wallets: 128, windowSeconds: 30 }), /windows is 20/);
  assert.throws(() => requireHistoryBudget({ durationSeconds: 60, inFlight: 64, messageBytes: 128, rate: 10, wallets: 128, windowSeconds: 5 }), /windowSeconds is 5/);
  assert.throws(() => requireHistoryBudget({ durationSeconds: 60, inFlight: 64, messageBytes: 128, rate: 500, wallets: 128, windowSeconds: 60 }), /rate \(writes\/s\) is 500/);
});

test('flushFit measures flush time per retained proposal; historyWindow summarises one window', () => {
  // E2 live (2026-12-19): 44 ms at 2,060 retained, 229 ms at 11,056, 526 ms at 21,850.
  const live = [[2_060, 44], [11_056, 229], [21_850, 526]].map(([totalProposals, persistenceFlushLastMs]) => ({ counters: { persistenceFlushLastMs, totalProposals } }));
  assert.equal(flushFit(live).usPerProposal, 24.5);
  assert.equal(flushFit(live.slice(0, 2)), null, 'fewer than three points is no fit');
  const window = historyWindow([
    { counters: { persistenceFlushCount: 10, persistenceFlushLastMs: 300, totalProposals: 10_000 }, gauges: { backpressurePendingCount: 4, persistencePendingChanges: 200 }, replication: [{ lag: 0 }, { lag: 12 }] },
    { counters: { persistenceFlushCount: 70, persistenceFlushLastMs: 900, totalProposals: 13_600 }, gauges: { backpressurePendingCount: 40, persistencePendingChanges: 650 }, replication: [{ lag: 3 }, { lag: null }] },
  ]);
  assert.deepEqual(window, { backpressurePeak: 40, flushLastMaxMs: 900, flushes: 60, followerLagMaxBytes: 12, persistPendingPeak: 650, retained: 13_600 });
  assert.deepEqual(historyWindow([]), { backpressurePeak: null, flushLastMaxMs: null, flushes: null, followerLagMaxBytes: null, persistPendingPeak: null, retained: null });
});

// ---------------------------------------------------------------------------------------
// Model check

const tree = (paths) => {
  const root = { children: [], name: '' };
  for (const nodePath of paths) {
    let node = root;
    for (const name of nodePath.split('/').filter(Boolean)) {
      let child = node.children.find((entry) => entry.name === name);
      if (!child) node.children.push(child = { children: [], name });
      node = child;
    }
  }
  return root;
};

test('modelCheck: every committed write present once, nothing extra, no failed write applied', () => {
  const scope = '/oak-chain/aa/bb/cc/0xw/org/content/page';
  const accepted = [
    { outcome: OUTCOME.COMMITTED, path: `${scope}/a` },
    { outcome: OUTCOME.COMMITTED, path: `${scope}/b` },
    { outcome: OUTCOME.FAILED, path: `${scope}/c` },
  ];
  assert.equal(modelCheck([{ id: 0, tree: tree([`${scope}/a`, `${scope}/b`]) }], accepted).ok, true);
  const missing = modelCheck([{ id: 0, tree: tree([`${scope}/a`]) }], accepted);
  assert.equal(missing.ok, false);
  assert.equal(missing.members[0].missing, 1);
  const extra = modelCheck([{ id: 0, tree: tree([`${scope}/a`, `${scope}/b`, `${scope}/z`]) }], accepted);
  assert.equal(extra.members[0].extra, 1);
  const failedApplied = modelCheck([{ id: 0, tree: tree([`${scope}/a`, `${scope}/b`, `${scope}/c`]) }], accepted);
  assert.equal(failedApplied.members[0].appliedNotCommitted, 1);
  assert.equal(failedApplied.members[0].examples[0].type, 'applied-not-committed');
  assert.equal(modelCheck([{ id: 1, tree: null }], accepted).members[0].missingExport, true);
});

test('firstLogMatch streams a log from an offset', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-edge-log-'));
  try {
    const file = path.join(dir, 'v.log');
    await writeFile(file, 'old FATAL before\nINFO one\nERROR OutOfMemoryError: Java heap space\n');
    assert.equal(await firstLogMatch(file, 17, /FATAL|OutOfMemoryError/), 'ERROR OutOfMemoryError: Java heap space');
    assert.equal(await firstLogMatch(file, 0, /FATAL/), 'old FATAL before');
    assert.equal(await firstLogMatch(path.join(dir, 'missing.log'), 0, /x/), null);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// ---------------------------------------------------------------------------------------
// Campaigns against the fake cluster

const healthyResources = async (target) => ({
  diskFreeBytes: 500 * GIB, hostMemoryBytes: 48 * GIB, rootBytes: 1_000_000, swapUsedBytes: 0,
  members: target.nodes.map((node) => ({ alive: true, cpuPercent: 5, id: node.id, pid: process.pid, rssBytes: 300 * 1024 ** 2 })),
});

async function withRoot(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oak-harness-edge-'));
  await writeFile(path.join(root, DISPOSABLE_MARKER), 'throwaway test root\n');
  try {
    return await fn(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

const testEnv = (root) => ({ CLUSTER_RUNTIME_ROOT: root, HOME: os.homedir(), OAK_VALIDATOR_HTTP_BASE_PORT: String(BASE_PORT), OPS_PROXY_PORT: '7' });

async function run(root, cluster, campaign, options = {}, { resources = healthyResources } = {}) {
  const result = await runCampaign(campaign, {
    'allow-class': 'D', 'drain-seconds': '20', 'recovery-seconds': '10', 'stable-seconds': '0', 'step-seconds': '1', ...options,
  }, { env: testEnv(root), exporter: cluster.exporter, faults: cluster.faults, fetchImpl: cluster.fetchImpl, repoRoot, resources, storeOps: cluster.storeOps });
  const tsv = await readFile(path.join(result.dir, 'assertions.tsv'), 'utf8');
  const rows = Object.fromEntries(tsv.trim().split('\n').slice(1).map((line) => {
    const cells = line.split('\t');
    return [`${cells[0]} ${cells[1]}`, cells[5]];
  }));
  const ledger = (await readFile(path.join(result.dir, 'ledger.ndjson'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { dir: result.dir, result, rows, writes: ledger.filter((row) => row.kind === 'write') };
}

const failing = (rows) => Object.entries(rows).filter(([, status]) => status !== 'PASS');

test('the edge campaigns are class D and name their scenarios', async () => {
  const byId = Object.fromEntries((await listCampaigns(repoRoot)).map((campaign) => [campaign.id, campaign]));
  for (const [id, scenario] of [['e0-calibration', 'edge-calibration'], ['e1-throughput-knee', 'edge-throughput-knee'], ['e2-hot-wallet', 'edge-hot-wallet'], ['e6-history', 'edge-history']]) {
    assert.equal(byId[id]?.riskClass, 'D', id);
    assert.equal(byId[id].scenario, scenario);
  }
});

test('e1-throughput-knee passes on a healthy cluster: ladder, governed answers, every write proven, step report', async () => withRoot(async (root) => {
  const cluster = consensusCluster(root, { commitDelayMs: 5, voteDelayMs: 5 });
  const { dir, result, rows, writes } = await run(root, cluster, 'e1-throughput-knee', { rates: '20,40', wallets: '4' });
  assert.deepEqual(failing(rows).filter(([key]) => !key.includes('accepted.committed')), [], JSON.stringify(failing(rows)));
  assert.equal(result.summary.status, 'PASS');
  assert.ok(writes.length >= 50 && writes.length <= 60, `${writes.length} writes`);
  for (const key of ['E1 answers.governed', 'E1 accepted.terminal', 'E1 queues.baseline', 'E1 digest.final', 'E1 model.exact', 'E1 values.sample', 'E1 guard.no-abort']) assert.equal(rows[key], 'PASS', key);
  const report = await readFile(path.join(dir, 'edge/E1.md'), 'utf8');
  assert.match(report, /\| E1@20 \| 20 \|/);
  assert.match(report, /\| E1@40 \| 40 \|/);
  const steps = JSON.parse(await readFile(path.join(dir, 'edge/E1-steps.json'), 'utf8')).steps;
  assert.equal(steps.length, 2);
  assert.ok(steps.every((step) => step.verdict.healthy));
}));

test('e1-throughput-knee stops the ladder at the first unhealthy step: governed 503s are a knee, not a failure', async () => withRoot(async (root) => {
  const cluster = consensusCluster(root, { commitDelayMs: 5, commitSpacingMs: 60, hardCap: 4, voteDelayMs: 5 });
  const { dir, rows } = await run(root, cluster, 'e1-throughput-knee', { rates: '40,80,160', wallets: '4' });
  assert.equal(rows['E1 answers.governed'], 'PASS');
  assert.equal(rows['E1 model.exact'], 'PASS');
  const steps = JSON.parse(await readFile(path.join(dir, 'edge/E1-steps.json'), 'utf8')).steps;
  assert.equal(steps.length, 1, 'the first step already refused more than 5%');
  assert.ok(steps[0].verdict.reasons.some((reason) => reason.kind === 'refusals'), JSON.stringify(steps[0].verdict));
}));

test('e1-throughput-knee fails on an ungoverned 500 and refuses a ladder beyond the budget', async () => withRoot(async (root) => {
  const cluster = consensusCluster(root, { commitDelayMs: 5, commitSpacingMs: 30, generic500: true, voteDelayMs: 5 });
  const { result, rows } = await run(root, cluster, 'e1-throughput-knee', { rates: '30', wallets: '4' });
  assert.equal(rows['E1 answers.governed'], 'FAIL');
  assert.equal(result.summary.status, 'FAIL');

  const refused = await run(root, consensusCluster(root), 'e1-throughput-knee', { rates: '500' });
  assert.equal(refused.rows['E1 harness.error'], 'UNKNOWN', 'a ladder beyond the budget is refused before the first request');
  assert.equal(refused.writes.length, 0, 'no write before the budget check');
}));

test('e1-throughput-knee refuses to load a cluster whose rate limiter is on', async () => withRoot(async (root) => {
  const { rows, writes } = await run(root, consensusCluster(root, { rateLimit: { writeRps: 20 } }), 'e1-throughput-knee', { rates: '20', wallets: '2' });
  assert.equal(rows['E1 limiter.off'], 'FAIL');
  assert.equal(writes.length, 0);
}));

test('e1-throughput-knee stops at once with a clear verdict when the abort guard trips', async () => withRoot(async (root) => {
  const lowDisk = async (target) => ({ ...(await healthyResources(target)), diskFreeBytes: 5 * GIB });
  const { result, rows, writes } = await run(root, consensusCluster(root, { commitDelayMs: 5 }), 'e1-throughput-knee', { rates: '20,40', wallets: '2' }, { resources: lowDisk });
  assert.equal(rows['E1 guard.no-abort'], 'FAIL');
  assert.equal(result.summary.status, 'FAIL');
  assert.ok(writes.length < 60, `${writes.length} writes after the trip`);
}));

test('e0-calibration places the per-wallet write limit at the ingress, and refuses a cluster without one', async () => withRoot(async (root) => {
  const limited = consensusCluster(root, { commitDelayMs: 5, rateLimit: { writeRps: 10 }, voteDelayMs: 5 });
  const { dir, rows, writes } = await run(root, limited, 'e0-calibration', { 'step-seconds': '2' });
  assert.equal(new Set(writes.map((row) => row.wallet)).size, 1, 'one wallet offers twice its write rate');
  for (const key of ['E0 limiter.configured', 'E0 answers.governed', 'E0 limiter.contract', 'E0 limiter.rate', 'E0 limiter.attributed', 'E0 model.exact']) assert.equal(rows[key], 'PASS', `${key}: ${JSON.stringify(rows)}`);
  assert.ok(existsSync(path.join(dir, 'edge/E0.md')));

  const open = await run(root, consensusCluster(root), 'e0-calibration', { 'step-seconds': '1', wallets: '2' });
  assert.equal(open.rows['E0 limiter.configured'], 'FAIL');
  assert.equal(open.writes.length, 0);
}));

test('e2-hot-wallet runs a hot and a spread phase at one rate and proves both', async () => withRoot(async (root) => {
  const cluster = consensusCluster(root, { commitDelayMs: 5, voteDelayMs: 5 });
  const { dir, rows, writes } = await run(root, cluster, 'e2-hot-wallet', { rate: '20', 'spread-wallets': '6' });
  for (const key of ['E2 answers.governed', 'E2 accepted.terminal', 'E2 model.exact', 'E2 values.sample']) assert.equal(rows[key], 'PASS', key);
  assert.equal(rows['E2 packing.engaged'], 'UNKNOWN', 'the fake has no packing counters: unknown, never healthy');
  const steps = JSON.parse(await readFile(path.join(dir, 'edge/E2-steps.json'), 'utf8')).steps;
  assert.deepEqual(steps.map((step) => step.label), ['E2-hot@20', 'E2-spread6@20']);
  const hotWallets = new Set(writes.filter((row) => row.phase === 'E2-hot@20').map((row) => row.wallet));
  assert.deepEqual([...hotWallets], [0]);
  assert.ok(new Set(writes.filter((row) => row.phase === 'E2-spread6@20').map((row) => row.wallet)).size > 1);
}));

test('e6-history runs one rate in windows, proves every write, and reports history as diagnostics (unknown without flush counters)', async () => withRoot(async (root) => {
  const cluster = consensusCluster(root, { commitDelayMs: 5, voteDelayMs: 5 });
  const { dir, result, rows, writes } = await run(root, cluster, 'e6-history', { 'duration-seconds': '20', rate: '10', wallets: '4', 'window-seconds': '10' });
  for (const key of ['E6 limiter.off', 'E6 answers.governed', 'E6 accepted.terminal', 'E6 model.exact', 'E6 values.sample']) assert.equal(rows[key], 'PASS', key);
  assert.equal(result.summary.status, 'PASS');
  assert.ok(writes.length >= 190 && writes.length <= 200, `${writes.length} writes`);
  assert.equal(rows['E6 history.flush-cost'], 'UNKNOWN', 'the fake serves no flush counters: unknown, never healthy');
  assert.equal(rows['E6 history.plateau'], 'UNKNOWN', 'a 20 s run does not outlast the retention window');
  const history = await readFile(path.join(dir, 'edge/E6-history.md'), 'utf8');
  assert.match(history, /\| E6@10\/m01 \|/);
  assert.match(history, /\| E6@10\/m02 \|/);

  const refused = await run(root, consensusCluster(root), 'e6-history', { 'duration-seconds': '900', rate: '100' });
  assert.equal(refused.rows['E6 harness.error'], 'UNKNOWN', 'a run beyond the history budget is refused before the first request');
  assert.equal(refused.writes.length, 0);
}));
