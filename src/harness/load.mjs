// Load generation and measurement for the edge campaigns (edge-scenarios.mjs): a Mac-safe budget,
// seeded wallets and payloads, an open-loop paced generator with an in-flight cap, latency
// percentiles, per-step statistics, the knee detector and the stage attribution. Everything here
// except runPaced's clock is pure, so the decisions a ladder takes are unit-tested.

import { prng } from './ordering-scenarios.mjs';

// Hard ceilings for every edge campaign; a campaign or flag asking for more refuses before the first
// request. They keep one shared MacBook usable while the cluster under test is pushed to its limits.
export const EDGE_BUDGET = Object.freeze({
  maxAttempts: 60_000,
  maxInFlight: 64,
  maxMessageBytes: 4_096,
  maxRate: 400,
  maxStepSeconds: 120,
  maxSteps: 8,
  maxWallets: 1_000,
});

export function requireEdgeBudget({ inFlight, messageBytes, rates, stepSeconds, wallets }) {
  const fail = (label, value, limit) => {
    throw new Error(`${label} is ${value}; the edge budget allows at most ${limit} (EDGE_BUDGET, load.mjs)`);
  };
  if (!Array.isArray(rates) || rates.length === 0 || rates.some((rate) => !(rate > 0))) throw new Error(`rates must be positive numbers, got ${JSON.stringify(rates)}`);
  if (rates.length > EDGE_BUDGET.maxSteps) fail('steps', rates.length, EDGE_BUDGET.maxSteps);
  for (const rate of rates) if (rate > EDGE_BUDGET.maxRate) fail('rate (writes/s)', rate, EDGE_BUDGET.maxRate);
  if (!(stepSeconds > 0) || stepSeconds > EDGE_BUDGET.maxStepSeconds) fail('stepSeconds', stepSeconds, EDGE_BUDGET.maxStepSeconds);
  if (!(inFlight > 0) || inFlight > EDGE_BUDGET.maxInFlight) fail('in-flight cap', inFlight, EDGE_BUDGET.maxInFlight);
  if (!(messageBytes > 0) || messageBytes > EDGE_BUDGET.maxMessageBytes) fail('messageBytes', messageBytes, EDGE_BUDGET.maxMessageBytes);
  if (!(wallets > 0) || wallets > EDGE_BUDGET.maxWallets) fail('wallets', wallets, EDGE_BUDGET.maxWallets);
  const attempts = Math.ceil(rates.reduce((sum, rate) => sum + rate * stepSeconds, 0));
  if (attempts > EDGE_BUDGET.maxAttempts) fail('planned attempts', attempts, EDGE_BUDGET.maxAttempts);
  return attempts;
}

// Which wallet the next write uses. `uniform` spreads over all, `hot` sends everything to wallet 0,
// `zipf:<s>` weights wallet k by 1/(k+1)^s (s defaults to 0.8).
export function walletChooser(random, count, distribution = 'uniform') {
  if (distribution === 'hot' || count === 1) return () => 0;
  if (distribution === 'uniform') return () => Math.floor(random() * count);
  const match = /^zipf(?::([0-9.]+))?$/.exec(String(distribution));
  if (!match) throw new Error(`unknown wallet distribution ${distribution} (uniform, hot, zipf[:s])`);
  const s = Number(match[1] ?? 0.8);
  const weights = Array.from({ length: count }, (_, k) => 1 / (k + 1) ** s);
  const total = weights.reduce((sum, w) => sum + w, 0);
  const cumulative = [];
  weights.reduce((sum, w, k) => (cumulative[k] = sum + w / total), 0);
  return () => {
    const u = random();
    let lo = 0;
    let hi = count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumulative[mid] < u) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

// A printable message of exactly `bytes` bytes (ASCII), led by a label that names the attempt.
export function payload(random, bytes, label = '') {
  const head = label ? `${label} ` : '';
  if (head.length >= bytes) return head.slice(0, bytes);
  let body = '';
  for (let i = head.length; i < bytes; i += 1) body += ALPHABET[Math.floor(random() * ALPHABET.length)];
  return head + body;
}

export { prng };

// Open-loop pacing: attempt i is due at start + i * (1000 / rate) ms. When the in-flight cap is full
// at an attempt's slot the attempt is skipped and counted as client-bound: the generator, not the
// cluster, limited the offered rate (by Little's law, in-flight = rate x answer latency, so this also
// says the answers got slow). `send(index)` returns a promise that settles when the answer arrived.
// `shouldStop()` is checked before every slot (guard trip, STOP file).
export async function runPaced({ maxInFlight, now = () => performance.now(), rate, seconds, send, shouldStop = () => false, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  const intervalMs = 1_000 / rate;
  const total = Math.max(1, Math.round(rate * seconds));
  const started = now();
  const pending = new Set();
  let sent = 0;
  let clientBound = 0;
  let stoppedEarly = false;
  for (let index = 0; index < total; index += 1) {
    if (shouldStop()) {
      stoppedEarly = true;
      break;
    }
    const due = started + index * intervalMs;
    const wait = due - now();
    if (wait > 1) await sleep(wait);
    if (pending.size >= maxInFlight) {
      clientBound += 1;
      continue;
    }
    sent += 1;
    const promise = Promise.resolve().then(() => send(index)).catch(() => {}).finally(() => pending.delete(promise));
    pending.add(promise);
  }
  await Promise.all([...pending]);
  return { clientBound, elapsedMs: now() - started, offered: total, sent, stoppedEarly };
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[rank];
}

export function latencySummary(values) {
  const sorted = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  const round = (value) => (value === null ? null : Math.round(value));
  return { count: sorted.length, max: round(sorted.at(-1) ?? null), p50: round(percentile(sorted, 50)), p95: round(percentile(sorted, 95)), p99: round(percentile(sorted, 99)) };
}

// Least-squares slope (per second) of [{ t (ms), v }].
export function slopePerSecond(points) {
  const usable = points.filter((point) => Number.isFinite(point.t) && Number.isFinite(point.v));
  if (usable.length < 3) return null;
  const n = usable.length;
  const meanT = usable.reduce((sum, point) => sum + point.t, 0) / n;
  const meanV = usable.reduce((sum, point) => sum + point.v, 0) / n;
  let num = 0;
  let den = 0;
  for (const point of usable) {
    num += (point.t - meanT) * (point.v - meanV);
    den += (point.t - meanT) ** 2;
  }
  return den === 0 ? 0 : (num / den) * 1_000;
}

// Answer classes of one attempt.
export function answerClass(attempt) {
  if (attempt.httpStatus === 0) return 'transport';
  if (attempt.httpStatus === 200 || attempt.httpStatus === 202) return 'accepted';
  if ((attempt.httpStatus === 429 || attempt.httpStatus === 503) && attempt.errorCode) return 'governed';
  return 'other';
}

// Statistics of one ladder step.
//   attempts  [{ invokedAt, answeredAt, httpStatus, errorCode, commitMs? }] (ms, one clock)
//   samples   leader queue samples in the step: [{ t (ms), pending, finalized, governor }]
//   run       runPaced's result
export function stepStats({ attempts, rate, run, samples = [], seconds }) {
  const classes = { accepted: 0, governed: 0, other: 0, transport: 0 };
  const codes = {};
  for (const attempt of attempts) {
    const kind = answerClass(attempt);
    classes[kind] += 1;
    if (kind !== 'accepted') {
      const key = `${attempt.httpStatus}${attempt.errorCode ? ` ${attempt.errorCode}` : ''}`;
      codes[key] = (codes[key] ?? 0) + 1;
    }
  }
  const elapsedS = Math.max(0.001, (run?.elapsedMs ?? seconds * 1_000) / 1_000);
  const withFinalized = samples.filter((sample) => Number.isFinite(sample.finalized));
  const finalizedDelta = withFinalized.length >= 2 ? withFinalized.at(-1).finalized - withFinalized[0].finalized : null;
  const sampleSpanS = withFinalized.length >= 2 ? (withFinalized.at(-1).t - withFinalized[0].t) / 1_000 : null;
  const tail = samples.filter((sample) => sample.t >= (samples.at(-1)?.t ?? 0) - 30_000);
  const governor = {};
  for (const sample of samples) if (sample.governor) governor[sample.governor] = (governor[sample.governor] ?? 0) + 1;
  return {
    accepted: classes.accepted,
    acceptedRate: classes.accepted / elapsedS,
    answerLatencyMs: latencySummary(attempts.map((attempt) => attempt.answeredAt - attempt.invokedAt)),
    clientBound: run?.clientBound ?? 0,
    codes,
    commitLatencyMs: latencySummary(attempts.map((attempt) => attempt.commitMs).filter((value) => value !== undefined && value !== null)),
    committedRate: finalizedDelta !== null && sampleSpanS > 0 ? finalizedDelta / sampleSpanS : null,
    elapsedS,
    governed: classes.governed,
    governor,
    maxPending: samples.reduce((max, sample) => Math.max(max, Number.isFinite(sample.pending) ? sample.pending : 0), 0),
    offered: run?.offered ?? attempts.length,
    offeredRate: rate,
    other: classes.other,
    pendingSlope: slopePerSecond(tail.map((sample) => ({ t: sample.t, v: sample.pending }))),
    sent: attempts.length,
    transport: classes.transport,
  };
}

export const KNEE_DEFAULTS = Object.freeze({
  backlogSlopeFraction: 0.05, // pending grows by more than 5% of the offered rate per second…
  clientBoundFraction: 0.02, // more than 2% of slots skipped at the in-flight cap
  commitP95Ms: 10_000,
  committedFraction: 0.9, // …while committing less than 90% of what was accepted
  refusalFraction: 0.05,
});

// Is the step healthy? Every reason it is not, named. `errors` (non-governed refusals or transport
// failures) is a correctness concern, not a capacity limit: the ladder stops at once.
export function kneeVerdict(stats, thresholds = {}) {
  const t = { ...KNEE_DEFAULTS, ...thresholds };
  const reasons = [];
  if (stats.other > 0 || stats.transport > 0) reasons.push({ kind: 'errors', detail: `${stats.other} ungoverned refusal(s), ${stats.transport} transport failure(s): ${JSON.stringify(stats.codes)}` });
  const refused = stats.sent ? (stats.governed + stats.other) / stats.sent : 0;
  if (refused > t.refusalFraction) reasons.push({ kind: 'refusals', detail: `${(refused * 100).toFixed(1)}% refused (${JSON.stringify(stats.codes)})` });
  if (stats.commitLatencyMs.p95 !== null && stats.commitLatencyMs.p95 > t.commitP95Ms) reasons.push({ kind: 'commit-latency', detail: `commit p95 ${stats.commitLatencyMs.p95} ms > ${t.commitP95Ms} ms` });
  if (stats.pendingSlope !== null && stats.pendingSlope > Math.max(1, t.backlogSlopeFraction * stats.offeredRate)
    && stats.committedRate !== null && stats.committedRate < t.committedFraction * stats.acceptedRate) {
    reasons.push({ kind: 'backlog-growing', detail: `pending +${stats.pendingSlope.toFixed(1)}/s over the last 30 s; committed ${stats.committedRate.toFixed(1)}/s < ${Math.round(t.committedFraction * 100)}% of accepted ${stats.acceptedRate.toFixed(1)}/s` });
  }
  const bound = stats.offered ? stats.clientBound / stats.offered : 0;
  if (bound > t.clientBoundFraction) reasons.push({ kind: 'client-bound', detail: `${(bound * 100).toFixed(1)}% of slots skipped at the in-flight cap (answers p95 ${stats.answerLatencyMs.p95} ms)` });
  return { healthy: reasons.length === 0, reasons };
}

// Where a step's work piled up: for each queue gauge (stage), its peak in the step and the time it
// first exceeded `threshold`; the stage whose gauge rose first is named as the first to saturate.
export const STAGE_GAUGES = Object.freeze([
  ['unverifiedQueueSize', 'verifier (signature and payment check)'],
  ['verifiedPackingBufferCount', 'packing buffer (per-wallet hold)'],
  ['releaseReadyProposalCount', 'release-ready (waiting for the Aeron sender)'],
  ['backpressurePendingCount', 'in the consensus log, not yet acknowledged (Aeron log, apply, durability)'],
  ['backpressureOverflowProposalCount', 'overflow (held back by backpressure)'],
  ['persistencePendingChanges', 'queue persistence'],
]);

// `thresholds` overrides the threshold per gauge: persistencePendingChanges counts changes (about four per
// proposal) that wait for the next persistence flush by design, so it only means "falling behind" past the
// flush batch size (persistence.flush.batch), not past a proposal count.
export function attribute(samples, { threshold = 50, thresholds = {} } = {}) {
  const stages = STAGE_GAUGES.map(([gauge, stage]) => {
    const limit = thresholds[gauge] ?? threshold;
    let peak = null;
    let firstOverAt = null;
    for (const sample of samples) {
      const value = sample.gauges?.[gauge];
      if (!Number.isFinite(value)) continue;
      peak = Math.max(peak ?? value, value);
      if (firstOverAt === null && value > limit) firstOverAt = sample.t;
    }
    return { firstOverAt, gauge, peak, stage, threshold: limit };
  });
  const over = stages.filter((entry) => entry.firstOverAt !== null).sort((a, b) => a.firstOverAt - b.firstOverAt || b.peak - a.peak);
  return { first: over[0] ?? null, stages, threshold };
}

// ---------------------------------------------------------------------------------------
// History (E6): one steady rate for many minutes, judged per window.

export const HISTORY_BUDGET = Object.freeze({ maxDurationSeconds: 900, maxWindows: 15, maxWindowSeconds: 120, minWindowSeconds: 10 });

export function requireHistoryBudget({ durationSeconds, inFlight, messageBytes, rate, wallets, windowSeconds }) {
  const fail = (label, value, limit) => {
    throw new Error(`${label} is ${value}; the history budget allows ${limit} (HISTORY_BUDGET/EDGE_BUDGET, load.mjs)`);
  };
  if (!(durationSeconds > 0) || durationSeconds > HISTORY_BUDGET.maxDurationSeconds) fail('durationSeconds', durationSeconds, `at most ${HISTORY_BUDGET.maxDurationSeconds}`);
  if (!(windowSeconds >= HISTORY_BUDGET.minWindowSeconds) || windowSeconds > HISTORY_BUDGET.maxWindowSeconds) fail('windowSeconds', windowSeconds, `${HISTORY_BUDGET.minWindowSeconds}-${HISTORY_BUDGET.maxWindowSeconds}`);
  const windows = Math.ceil(durationSeconds / windowSeconds);
  if (windows > HISTORY_BUDGET.maxWindows) fail('windows', windows, `at most ${HISTORY_BUDGET.maxWindows}`);
  // The step budget covers rate, in-flight cap, message size and wallets; attempts are the whole run's.
  requireEdgeBudget({ inFlight, messageBytes, rates: [rate], stepSeconds: Math.min(windowSeconds, EDGE_BUDGET.maxStepSeconds), wallets });
  const attempts = Math.ceil(rate * durationSeconds);
  if (attempts > EDGE_BUDGET.maxAttempts) fail('planned attempts', attempts, `at most ${EDGE_BUDGET.maxAttempts} (the largest run the strict-export proof is validated for)`);
  return { attempts, windows };
}

// Least-squares fit of the leader's last persistence flush time against the proposals it retains:
// microseconds per retained proposal, from samples that carry both (null without at least 3 distinct points).
export function flushFit(samples) {
  const points = samples
    .map((sample) => ({ t: sample.counters?.totalProposals, v: sample.counters?.persistenceFlushLastMs }))
    .filter((point) => Number.isFinite(point.t) && Number.isFinite(point.v) && point.t > 0 && point.v > 0);
  if (new Set(points.map((point) => point.t)).size < 3) return null;
  // slopePerSecond fits per 1000 units of t; here t is a proposal count, so ms per 1000 proposals = µs per proposal.
  const usPerProposal = slopePerSecond(points);
  return { points: points.length, usPerProposal: Math.round(usPerProposal * 10) / 10 };
}

// One window's history from its samples: retained proposals at its end, the slowest flush it saw,
// flushes in it, and the peaks of the persistence buffer, the proposals in flight and follower lag.
export function historyWindow(samples) {
  const last = (key) => [...samples].reverse().find((sample) => Number.isFinite(sample.counters?.[key]))?.counters[key] ?? null;
  const first = (key) => samples.find((sample) => Number.isFinite(sample.counters?.[key]))?.counters[key] ?? null;
  const peak = (pick) => samples.reduce((max, sample) => {
    const value = pick(sample);
    return Number.isFinite(value) ? Math.max(max ?? value, value) : max;
  }, null);
  const flushes = last('persistenceFlushCount') !== null && first('persistenceFlushCount') !== null ? last('persistenceFlushCount') - first('persistenceFlushCount') : null;
  return {
    backpressurePeak: peak((sample) => sample.gauges?.backpressurePendingCount),
    flushLastMaxMs: peak((sample) => sample.counters?.persistenceFlushLastMs),
    flushes,
    followerLagMaxBytes: peak((sample) => (sample.replication ?? []).reduce((max, entry) => (Number.isFinite(entry.lag) ? Math.max(max ?? entry.lag, entry.lag) : max), null)),
    persistPendingPeak: peak((sample) => sample.gauges?.persistencePendingChanges),
    retained: last('totalProposals'),
  };
}
