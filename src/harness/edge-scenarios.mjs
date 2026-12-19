// Edge campaigns: where does the current validator implementation stop scaling, and which stage of
// the write path is responsible? Design: oak-chain-edge-load-test-design.md; the limits each stage
// targets: consensus-edge-map.md. Risk class D: a disposable root, under the abort guard tightened for
// a shared Mac (edgeGuard), with the load budget of load.mjs (EDGE_BUDGET).
//
// Shape of every stage: a settled cluster; the load wallets registered on every member; open-loop
// traffic at a paced rate (load.mjs runPaced), raised step by step until the first unhealthy step
// (kneeVerdict). While it runs, the leader's queue snapshot and governor are sampled every second,
// per-process CPU/RSS and follower replication every 5 s, and a sample of accepted writes is polled
// to COMMITTED for commit latency. Throughput never excuses a lost write: after the traffic every
// accepted write reaches a terminal state, the queues return to baseline, the strict digest is
// identical on every member, each member's strict export holds exactly the COMMITTED writes under the
// run's namespaces (no loss, no duplicate, no FAILED write applied), and a sample of records carries
// exactly the submitted values on every member.
//
//   S0 edge-calibration     a known limit (rate limiter) must be attributed to the ingress, nothing else
//   S1 edge-throughput-knee ladder of offered rates; where it saturates and which stage fills first
//   S2 edge-hot-wallet      one wallet vs many at the same rate: does packing engage, what does it cost

import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';

import { expectedRecord } from '../record.mjs';
import { classifyOperation, harnessSigner, OUTCOME, registerOnMember, signedWriteForm } from './client.mjs';
import { DRAIN_GAUGES, guarded, queueSnapshots } from './destructive-scenarios.mjs';
import { STATUS } from './evidence.mjs';
import { digestGate, gateSettled, logSize, validatorLog } from './fault-scenarios.mjs';
import { sampleHostResources } from './guard.mjs';
import {
  answerClass, attribute, flushFit, historyWindow, KNEE_DEFAULTS, kneeVerdict, payload, prng, requireEdgeBudget, requireHistoryBudget, runPaced, stepStats, walletChooser,
} from './load.mjs';
import { findLeader } from './observe.mjs';
import { compareAcrossNodes, compareExpected, readEverywhere } from './oracle.mjs';
import { processState } from './target.mjs';

const GIB = 1024 ** 3;
const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lower = (value) => String(value ?? '').toLowerCase();
const parentOf = (nodePath) => String(nodePath).split('/').slice(0, -1).join('/');
const round1 = (value) => (value === null || value === undefined ? null : Math.round(value * 10) / 10);

async function pool(items, concurrency, worker) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await worker(items[index], index);
    }
  }));
}

// ---------------------------------------------------------------------------------------
// Guard, plan, configuration

// The charter §4.2 guard, tightened for a MacBook in daily use: combined validator RSS above 6 GiB or
// CPU above 600% for 60 s, less than 20 GiB free disk, root growth above 5 GiB, swap +1 GiB in 5 min,
// and any validator exit (no edge stage plans a fault).
export function edgeGuard(params = {}, totalMemory = os.totalmem()) {
  return {
    cpuMaxPercent: Number(params.cpuMaxPercent ?? 600),
    cpuSustainMs: 60_000,
    diskFreeMinBytes: 20 * GIB,
    growthMaxBytes: 5 * GIB,
    processDeath: true,
    rssMaxFraction: (Number(params.rssMaxGiB ?? 6) * GIB) / totalMemory,
    rssSustainMs: 60_000,
    ...(params.guard ?? {}),
  };
}

export function edgePlan(params = {}) {
  const rates = (Array.isArray(params.rates) ? params.rates : [params.rate ?? 25]).map(Number);
  const plan = {
    distribution: params.distribution ?? 'uniform',
    drainMs: Number(params.drainSeconds ?? 300) * 1_000,
    inFlight: Number(params.maxInFlight ?? 64),
    knee: { ...KNEE_DEFAULTS, ...(params.knee ?? {}) },
    latencySample: Number(params.latencySample ?? 0.05),
    messageBytes: Number(params.messageBytes ?? 128),
    rates,
    stepSeconds: Number(params.stepSeconds ?? 60),
    valueSample: Number(params.valueSample ?? 100),
    wallets: Number(params.wallets ?? 128),
  };
  plan.plannedAttempts = requireEdgeBudget(plan);
  return plan;
}

function configValue(configJson, pidSuffix, name) {
  const entry = (configJson?.pids ?? []).find((candidate) => String(candidate.pid).endsWith(pidSuffix));
  const value = entry?.attributes?.find((attribute) => attribute.id === name)?.value;
  return value === undefined ? null : value;
}

async function memberConfigs(ctx) {
  return Promise.all(ctx.target.nodes.map(async (node) => ({ id: node.id, json: (await ctx.http.request(`${node.url}/v1/config`)).json })));
}

// The settings an edge stage depends on, as every member reports them.
export function edgeSettings(configs) {
  return configs.map(({ id, json }) => ({
    id,
    rateLimit: {
      burst: Number(configValue(json, 'RateLimiterTuningConfig', 'burst.size')),
      enabled: String(configValue(json, 'RateLimiterTuningConfig', 'enabled')) === 'true',
      globalRps: Number(configValue(json, 'RateLimiterTuningConfig', 'global.rps')),
      rps: Number(configValue(json, 'RateLimiterTuningConfig', 'requests.per.second')),
      writeRps: Number(configValue(json, 'RateLimiterTuningConfig', 'write.rps')),
    },
    queue: {
      batch: Number(configValue(json, 'ProposalQueueTuningConfig', 'max.message.batch')),
      hardMaxPending: Number(configValue(json, 'ProposalQueueTuningConfig', 'hard.max.pending.proposals')),
      maxPendingMessages: Number(configValue(json, 'ProposalQueueTuningConfig', 'max.pending.messages')),
      persistenceFlushBatch: Number(configValue(json, 'ProposalQueueTuningConfig', 'persistence.flush.batch')) || null,
      persistenceFlushIntervalMs: Number(configValue(json, 'ProposalQueueTuningConfig', 'persistence.flush.interval.ms')) || null,
      processedRetentionMs: Number(configValue(json, 'ProposalQueueTuningConfig', 'processed.retention.ms')) || null,
      spillMaxBytes: Number(configValue(json, 'ProposalQueueTuningConfig', 'payload.spill.max.bytes')),
    },
    verifyOnApply: configValue(json, 'NodeRuntimeTuningConfig', 'verify.signatures.on.apply'),
  }));
}

// ---------------------------------------------------------------------------------------
// Wallets and traffic

function loadSigners(ctx, prefix, count) {
  return Array.from({ length: count }, (_, index) => harnessSigner(`${ctx.seed}/${prefix}/${index}`));
}

// Registration is member-local, so every load wallet is registered on every member (one ledger row each).
async function registerLoadWallets(ctx, sid, signers) {
  const failures = [];
  await pool(signers, 8, async (signer) => {
    const rows = await Promise.all(ctx.target.nodes.map((node) => registerOnMember(ctx.http, node.url, ctx.run, signer)));
    for (const row of rows) if (!(row.httpStatus >= 200 && row.httpStatus < 300)) failures.push(`${signer.address.slice(0, 10)}@${row.url}: http ${row.httpStatus}`);
  });
  ctx.run.assert({
    assertionId: 'wallets.registered', evidence: 'ledger.ndjson', expected: `${signers.length} load wallet(s) registered on every member (2xx)`,
    observed: failures.length ? `${failures.length} failed, first: ${failures.slice(0, 3).join('; ')}` : `${signers.length} × ${ctx.target.size} registrations 2xx`,
    scenarioId: sid, status: pass(failures.length === 0),
  });
  return failures.length === 0;
}

// Checks the run's STOP file at most every 500 ms.
function stopFile(ctx) {
  let checkedAt = 0;
  let stopped = false;
  return () => {
    const now = Date.now();
    if (!stopped && now - checkedAt >= 500) {
      checkedAt = now;
      stopped = existsSync(`${ctx.run.dir}/STOP`);
    }
    return stopped;
  };
}

// Polls a sample of accepted writes on the leader until they are terminal: their commit latency is
// measured from the answer to the first poll that sees COMMITTED (poll interval: the resolution).
function commitTracker(ctx, leaderUrl, { maxTracked = 48, pollMs = 250 } = {}) {
  const open = new Set();
  let stopped = false;
  let polls = 0;
  const loop = (async () => {
    while (!stopped) {
      const batch = [...open];
      await pool(batch, 8, async (attempt) => {
        const response = await ctx.http.request(`${leaderUrl}/v1/ops/operations/${encodeURIComponent(attempt.id)}`, { timeout: 3_000 });
        polls += 1;
        const verdict = classifyOperation(response.status === 200 ? response.json : null);
        if (verdict) {
          attempt.commitMs = ctx.clock() - attempt.answeredAt;
          attempt.trackedOutcome = verdict.outcome;
          open.delete(attempt);
        }
      });
      await sleep(pollMs);
    }
  })();
  return {
    isOpen: (attempt) => open.has(attempt),
    polls: () => polls,
    track(attempt) {
      if (open.size >= maxTracked) return false;
      open.add(attempt);
      return true;
    },
    // Waits up to graceMs for the tracked writes; any still open is censored (commitMs stays unset).
    async stop(graceMs = 30_000) {
      const started = Date.now();
      while (open.size && Date.now() - started < graceMs) await sleep(250);
      const censored = [...open];
      for (const attempt of censored) attempt.commitCensored = true;
      stopped = true;
      await loop;
      return { censored: censored.length, polls };
    },
  };
}

const SAMPLED_GAUGES = Object.freeze([
  'pendingCount', 'unverifiedQueueSize', 'verifiedPackingBufferCount', 'releaseReadyProposalCount', 'releaseReadyBatchCount',
  'backpressurePendingCount', 'backpressureOverflowProposalCount', 'persistencePendingChanges', 'payloadSpoolBytes',
]);

const SAMPLED_COUNTERS = Object.freeze([
  'totalFinalizedCountLifetime', 'totalVerifiedCountLifetime', 'totalProposalsSentLifetime', 'adaptivePackingDrainedProposalCountTotal',
  'adaptivePackingCreatedBatchCountTotal', 'payloadOverloadRejectCount', 'backpressureTimeoutCount', 'proposalsWithRetries',
  'verifierAvgSignatureMs', 'verifierAvgTotalMs', 'verifierQueueWaitAvgMs', 'persistenceFlushAvgMs', 'persistenceFlushLastMs', 'persistenceFlushCount',
  'enqueuePersistAvgMs', 'totalProposals',
]);

const pick = (data, keys) => Object.fromEntries(keys.map((key) => [key, typeof data?.[key] === 'number' ? data[key] : null]));

// Leader queue and governor every sampleMs; per-process CPU/RSS and follower replication every resourceMs.
// Each sample carries the phase label current when it was taken.
function startSampler(ctx, { leaderUrl, phase, resourceMs = 5_000, sampleMs = 1_000 }) {
  const samples = [];
  let stopped = false;
  let lastResources = -Infinity;
  const followers = ctx.target.nodes.filter((node) => node.url !== leaderUrl);
  const loop = (async () => {
    while (!stopped) {
      const t = ctx.clock();
      const [queue, flow] = await Promise.all([
        ctx.http.request(`${leaderUrl}/v1/ops/snapshots/queue`, { timeout: 2_000 }),
        ctx.http.request(`${leaderUrl}/v1/proposals/release-flow`, { timeout: 2_000 }),
      ]);
      const data = queue.status === 200 ? (queue.json?.data ?? null) : null;
      const sample = {
        counters: pick(data, SAMPLED_COUNTERS),
        finalized: data?.totalFinalizedCountLifetime ?? null,
        gauges: pick(data, SAMPLED_GAUGES),
        governor: flow.json?.governor?.state ?? data?.adaptiveReleaseGovernorState ?? null,
        pending: data?.pendingCount ?? null,
        phase: phase.label,
        reasons: flow.json?.governor?.reasonCodes ?? null,
        status: { flow: flow.status, queue: queue.status },
        step: phase.index,
        t,
      };
      if (t - lastResources >= resourceMs) {
        lastResources = t;
        const [resources, replication] = await Promise.all([
          (ctx.resources ?? sampleHostResources)(ctx.target).catch(() => null),
          Promise.all(followers.map(async (node) => {
            const response = await ctx.http.request(`${node.url}/v1/ops/snapshots/replication`, { timeout: 2_000 });
            const body = response.json?.data ?? response.json ?? {};
            return { id: node.id, lag: typeof body.replicationLag === 'number' ? body.replicationLag : null, status: response.status };
          })),
        ]);
        sample.members = resources?.members?.map((member) => ({ cpu: member.cpuPercent, id: member.id, rssMiB: member.rssBytes === null ? null : Math.round(member.rssBytes / 1024 ** 2) })) ?? null;
        sample.replication = replication;
      }
      samples.push(sample);
      await ctx.run.appendSample({ kind: 'edge.sample', ...sample });
      const wait = sampleMs - (ctx.clock() - t);
      if (wait > 0 && !stopped) await sleep(wait);
    }
  })();
  return {
    samples,
    async stop() {
      stopped = true;
      await loop;
    },
  };
}

// One write: signed (legacy EIP-191 unless the target signs envelopes), posted to the leader, recorded
// as a compact ledger row. Accepted writes are tracked to COMMITTED with probability `latencySample`.
// `walletHeader` names the wallet in X-Wallet-Address, which the ingress rate limiter's per-wallet write
// bucket reads (RateLimiter.getWalletAddress); without it that bucket does not apply.
function writeSender(ctx, { attempts, choose, headers = {}, latencySample, leaderUrl, messageBytes, organization, phase, random, signers, tracker, walletHeader = false }) {
  return async (index) => {
    const walletIndex = choose();
    const signer = signers[walletIndex];
    const message = payload(random, messageBytes, `edge ${phase.label} ${index}`);
    const { form } = await signedWriteForm(ctx.http, ctx.target, ctx.run, { message, organization, signer });
    const attempt = {
      answeredAt: null, errorCode: null, httpStatus: null, id: lower(form.proposalId), invokedAt: ctx.clock(), message, organization, path: null, phase: phase.label,
      step: phase.index, wallet: lower(signer.address),
    };
    attempts.push(attempt);
    const requestHeaders = walletHeader ? { ...headers, 'X-Wallet-Address': lower(signer.address) } : headers;
    const response = await ctx.http.request(`${leaderUrl}/v1/propose-write`, { form, headers: requestHeaders, method: 'POST', timeout: 30_000 });
    attempt.answeredAt = ctx.clock();
    attempt.httpStatus = response.status;
    attempt.errorCode = response.json?.code ?? response.json?.error?.code ?? response.json?.errorCode ?? null;
    const accepted = response.status === 200 || response.status === 202;
    if (accepted) {
      attempt.id = lower(response.json?.operationId ?? attempt.id);
      attempt.path = response.json?.storagePath ?? null;
      if (random() < latencySample) tracker.track(attempt);
    } else {
      attempt.rateLimit = response.headers?.['x-ratelimit-limit'] ?? null;
      attempt.body = String(response.text ?? response.error ?? '').slice(0, 300);
    }
    await ctx.run.appendLedger({
      answerMs: Math.round(attempt.answeredAt - attempt.invokedAt), code: attempt.errorCode, id: attempt.id, kind: 'write', path: attempt.path, phase: phase.label,
      status: attempt.httpStatus, wallet: walletIndex, ...(accepted ? {} : { body: attempt.body, rateLimit: attempt.rateLimit }),
    });
  };
}

// The provisional commit latency of a step's tracked writes at its end: a write still open for longer
// than the threshold counts with its age, so a stalled commit stops the ladder without waiting for it.
function provisional(attempts, tracker, now, thresholdMs) {
  return attempts.map((attempt) => {
    if (attempt.commitMs !== undefined || !tracker.isOpen(attempt)) return attempt;
    const age = now - attempt.answeredAt;
    return age > thresholdMs ? { ...attempt, commitMs: age } : attempt;
  });
}

// Runs one paced phase and returns its step record (statistics, verdict, attribution).
async function runPhase(ctx, { attempts, choose, headers, index, label, leaderId, leaderUrl, organization, phase, plan, random, rate, sampler, seconds, settings = [], signers, stop, tracker, walletHeader }) {
  ctx.checkpoint();
  phase.index = index;
  phase.label = label;
  const phaseAttempts = [];
  const startedAt = ctx.clock();
  await ctx.run.event('edge.phase.start', { index, label, rate, seconds });
  const result = await runPaced({
    maxInFlight: plan.inFlight, rate, seconds,
    send: writeSender(ctx, { attempts: phaseAttempts, choose, headers, latencySample: plan.latencySample, leaderUrl, messageBytes: plan.messageBytes, organization, phase, random, signers, tracker, walletHeader }),
    shouldStop: () => stop() || Boolean(ctx.guard?.tripped()),
  });
  attempts.push(...phaseAttempts);
  const endedAt = ctx.clock();
  const samples = sampler.samples.filter((sample) => sample.phase === label);
  const stats = stepStats({ attempts: provisional(phaseAttempts, tracker, endedAt, plan.knee.commitP95Ms), rate, run: result, samples, seconds });
  const verdict = kneeVerdict(stats, plan.knee);
  const flushBatch = (settings.find((entry) => entry.id === leaderId) ?? settings[0])?.queue?.persistenceFlushBatch ?? 500;
  const attribution = attribute(samples, { threshold: Math.max(25, rate), thresholds: { persistencePendingChanges: flushBatch } });
  const step = { attribution, endedAt, index, label, rate, result, startedAt, stats, verdict };
  await ctx.run.event('edge.phase.end', {
    accepted: round1(stats.acceptedRate), clientBound: stats.clientBound, committed: round1(stats.committedRate), first: attribution.first?.gauge ?? null, healthy: verdict.healthy,
    index, label, rate, reasons: verdict.reasons.map((reason) => reason.kind),
  });
  return step;
}

// Final statistics once every tracked commit is known (or censored).
function finalStats(step, attempts, plan) {
  const own = attempts.filter((attempt) => attempt.phase === step.label);
  const stats = stepStats({ attempts: own, rate: step.rate, run: step.result, samples: step.samplesForStats ?? [], seconds: step.result?.elapsedMs / 1_000 });
  return { ...step.stats, answerLatencyMs: stats.answerLatencyMs, commitCensored: own.filter((attempt) => attempt.commitCensored).length, commitLatencyMs: stats.commitLatencyMs };
}

// Packing over a phase, from the leader's lifetime counters: proposals drained per batch created.
function packingOf(samples) {
  const usable = samples.filter((sample) => Number.isFinite(sample.counters?.adaptivePackingDrainedProposalCountTotal) && Number.isFinite(sample.counters?.adaptivePackingCreatedBatchCountTotal));
  if (usable.length < 2) return { batches: null, drained: null, meanBatch: null };
  const drained = usable.at(-1).counters.adaptivePackingDrainedProposalCountTotal - usable[0].counters.adaptivePackingDrainedProposalCountTotal;
  const batches = usable.at(-1).counters.adaptivePackingCreatedBatchCountTotal - usable[0].counters.adaptivePackingCreatedBatchCountTotal;
  return { batches, drained, meanBatch: batches > 0 ? round1(drained / batches) : null };
}

function cpuOf(samples) {
  const byMember = {};
  for (const sample of samples) {
    for (const member of sample.members ?? []) {
      if (!Number.isFinite(member.cpu)) continue;
      (byMember[member.id] ??= []).push(member.cpu);
    }
  }
  return Object.fromEntries(Object.entries(byMember).map(([id, values]) => [id, { max: Math.round(Math.max(...values)), mean: Math.round(values.reduce((a, b) => a + b, 0) / values.length) }]));
}

// ---------------------------------------------------------------------------------------
// Proof after the traffic (scaled oracle)

// The first line of a log written since `fromOffset` that matches, streamed (logs grow by hundreds of
// MB under load), or null.
export async function firstLogMatch(file, fromOffset, pattern) {
  let stream;
  try {
    stream = createReadStream(file, { encoding: 'utf8', start: fromOffset });
  } catch (_error) {
    return null;
  }
  const lines = createInterface({ crlfDelay: Infinity, input: stream });
  try {
    for await (const line of lines) if (pattern.test(line)) return line;
  } catch (_error) {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
  return null;
}

// Every accepted write's terminal outcome, from the leader's ops route (which answers from replicated
// state once the leader's queue forgot it). The leader is found once per pass, not per write.
async function reconcileAccepted(ctx, accepted, deadlineMs) {
  const started = Date.now();
  let open = accepted.filter((attempt) => !attempt.outcome);
  let passes = 0;
  while (open.length && Date.now() - started <= deadlineMs) {
    ctx.checkpoint();
    passes += 1;
    const leader = await findLeader(ctx.http, ctx.target);
    if (leader) {
      await pool(open, 16, async (attempt) => {
        const response = await ctx.http.request(`${leader.url}/v1/ops/operations/${encodeURIComponent(attempt.id)}`, { timeout: 5_000 });
        const verdict = classifyOperation(response.status === 200 ? response.json : null);
        if (verdict) {
          attempt.outcome = verdict.outcome;
          if (verdict.reason) attempt.reason = verdict.reason;
        }
      });
    }
    open = open.filter((attempt) => !attempt.outcome);
    if (open.length) await sleep(2_000);
  }
  for (const attempt of open) {
    attempt.outcome = OUTCOME.UNKNOWN;
    attempt.reason = `not terminal within ${deadlineMs / 1_000}s`;
  }
  return { elapsedMs: Date.now() - started, open: open.length, passes };
}

function exportChildren(tree, nodePath) {
  let node = tree;
  for (const name of nodePath.split('/').filter(Boolean)) {
    node = (node?.children ?? []).find((child) => child.name === name);
    if (!node) return null;
  }
  return (node.children ?? []).map((child) => child.name);
}

// Under every scope (a record's parent) the run wrote to, each member's strict export holds exactly
// the COMMITTED writes: none missing, none extra (a duplicate, or a write that ended FAILED/REJECTED
// but was applied anyway).
export function modelCheck(exportsByMember, accepted) {
  const expected = new Map();
  const notCommitted = new Map();
  for (const attempt of accepted) {
    if (!attempt.path) continue;
    const scope = parentOf(attempt.path);
    const name = attempt.path.slice(scope.length + 1);
    const bucket = attempt.outcome === OUTCOME.COMMITTED ? expected : notCommitted;
    if (!bucket.has(scope)) bucket.set(scope, new Set());
    bucket.get(scope).add(name);
  }
  const scopes = [...new Set([...expected.keys(), ...notCommitted.keys()])].sort();
  const members = exportsByMember.map(({ id, tree }) => {
    if (!tree) return { id, missingExport: true };
    let missing = 0;
    let extra = 0;
    let appliedNotCommitted = 0;
    const examples = [];
    for (const scope of scopes) {
      const present = new Set(exportChildren(tree, scope) ?? []);
      const want = expected.get(scope) ?? new Set();
      for (const name of want) {
        if (!present.has(name)) {
          missing += 1;
          if (examples.length < 5) examples.push({ path: `${scope}/${name}`, type: 'missing' });
        }
      }
      for (const name of present) {
        if (want.has(name)) continue;
        if (notCommitted.get(scope)?.has(name)) appliedNotCommitted += 1;
        else extra += 1;
        if (examples.length < 5) examples.push({ path: `${scope}/${name}`, type: notCommitted.get(scope)?.has(name) ? 'applied-not-committed' : 'extra' });
      }
    }
    return { appliedNotCommitted, examples, extra, id, missing };
  });
  const ok = members.every((member) => !member.missingExport && member.missing === 0 && member.extra === 0 && member.appliedNotCommitted === 0);
  return { committed: [...expected.values()].reduce((sum, set) => sum + set.size, 0), members, ok, scopes: scopes.length };
}

async function prove(ctx, sid, { attempts, baseline, logOffsets, pidsBefore, plan, random }) {
  // A transport failure (status 0) fails answers.governed; it has no path, so it is not part of the model.
  const accepted = attempts.filter((attempt) => answerClass(attempt) === 'accepted');
  const reconciliation = await reconcileAccepted(ctx, accepted, plan.drainMs);
  const counts = Object.fromEntries(Object.values(OUTCOME).map((outcome) => [outcome, accepted.filter((attempt) => attempt.outcome === outcome).length]));
  ctx.run.assert({
    assertionId: 'accepted.terminal', evidence: 'ledger.ndjson',
    expected: `every accepted write (${accepted.length}) reaches COMMITTED, REJECTED or FAILED within ${plan.drainMs / 1_000}s of the traffic`,
    observed: `${Object.entries(counts).map(([key, value]) => `${key}=${value}`).join(' ')} after ${reconciliation.elapsedMs}ms (${reconciliation.passes} pass(es))`,
    scenarioId: sid, status: accepted.length === 0 ? STATUS.UNKNOWN : pass(reconciliation.open === 0),
  });
  ctx.run.assert({
    assertionId: 'accepted.committed', evidence: 'ledger.ndjson', kind: 'diagnostic',
    expected: 'every accepted write COMMITTED (a FAILED or REJECTED outcome after a 202 is worth explaining)',
    observed: `${counts[OUTCOME.COMMITTED] ?? 0}/${accepted.length} COMMITTED${accepted.filter((attempt) => attempt.outcome !== OUTCOME.COMMITTED).slice(0, 2).map((attempt) => `; ${attempt.outcome}: ${String(attempt.reason ?? '').slice(0, 120)}`).join('')}`,
    scenarioId: sid, status: pass(accepted.every((attempt) => attempt.outcome === OUTCOME.COMMITTED)),
  });

  // Queues back to their pre-traffic values.
  const drainStarted = Date.now();
  let drained = false;
  let last = [];
  while (Date.now() - drainStarted <= plan.drainMs) {
    last = await queueSnapshots(ctx);
    const known = last.every((entry) => entry.data && DRAIN_GAUGES.some((gauge) => typeof entry.data[gauge] === 'number'));
    drained = known && last.every((entry) => DRAIN_GAUGES.every((gauge) => {
      const now = entry.data[gauge];
      const before = baseline.find((prior) => prior.id === entry.id)?.data?.[gauge];
      return typeof now !== 'number' || now <= Math.max(0, typeof before === 'number' ? before : 0);
    }));
    if (drained) break;
    await sleep(2_000);
  }
  await ctx.run.writeJson(`edge/${sid}-drain.json`, { baseline, last });
  const residue = last.flatMap((entry) => DRAIN_GAUGES.filter((gauge) => typeof entry.data?.[gauge] === 'number' && entry.data[gauge] > Math.max(0, baseline.find((prior) => prior.id === entry.id)?.data?.[gauge] ?? 0)).map((gauge) => `${entry.id}:${gauge}=${entry.data[gauge]}`));
  ctx.run.assert({
    assertionId: 'queues.baseline', evidence: `edge/${sid}-drain.json`, expected: `every queue, overflow and persistence gauge on every member back to its baseline within ${plan.drainMs / 1_000}s`,
    observed: drained ? `baseline after ${Date.now() - drainStarted}ms` : (last.some((entry) => !entry.data) ? `queue snapshot missing on ${last.filter((entry) => !entry.data).map((entry) => entry.id).join(',')}` : `not drained: ${residue.join(', ') || 'no gauges'}`),
    scenarioId: sid, status: drained ? STATUS.PASS : (last.some((entry) => !entry.data) ? STATUS.UNKNOWN : STATUS.FAIL),
  });

  const pidsAfter = await Promise.all(ctx.target.nodes.map(ctx.processState ?? processState));
  const replaced = pidsAfter.filter((proc, index) => !proc.pid || proc.pid !== pidsBefore[index].pid || !proc.command);
  ctx.run.assert({
    assertionId: 'processes.survived', evidence: 'timeline.ndjson', expected: 'no validator process exited or was replaced under the load',
    observed: pidsAfter.map((proc, index) => `${index}:${pidsBefore[index].pid}→${proc.pid ?? 'none'}`).join(' '), scenarioId: sid, status: pass(replaced.length === 0),
  });
  const fatal = [];
  for (const node of ctx.target.nodes) {
    const line = await firstLogMatch(validatorLog(ctx, node.id), logOffsets[node.id], /OutOfMemoryError|Too many open files|FATAL|MediaDriver.*(?:crash|terminat)/i);
    if (line) fatal.push(`${node.id}: ${line.trim().slice(0, 160)}`);
  }
  ctx.run.assert({
    assertionId: 'logs.no-fatal', evidence: 'logs/', expected: 'no OOM, "Too many open files", fatal or MediaDriver crash in any validator log during the stage',
    observed: fatal.length ? fatal.join('; ') : 'none', scenarioId: sid, status: pass(fatal.length === 0),
  });

  // State: identical everywhere, and exactly the committed writes under the run's namespaces.
  const settled = await gateSettled(ctx, sid, 'after-drain', { deadlineMs: ctx.recoveryMs });
  if (!settled.settled) return;
  const comparison = await digestGate(ctx, sid, 'final', { settleMs: 30_000 });
  const exportsByMember = ctx.target.nodes.map((node, index) => {
    const result = comparison?.results?.[index];
    return { id: node.id, tree: result?.ok ? result.export?.trees?.['/'] : null };
  });
  const model = modelCheck(exportsByMember, accepted);
  await ctx.run.writeJson(`edge/${sid}-model.json`, model);
  ctx.run.assert({
    assertionId: 'model.exact', evidence: `edge/${sid}-model.json`,
    expected: 'under every namespace the stage wrote to, each member\'s strict export holds exactly the COMMITTED writes: none missing, no duplicate or extra node, no FAILED/REJECTED write applied',
    observed: comparison ? `${model.committed} committed writes in ${model.scopes} namespaces; ${model.members.map((member) => (member.missingExport ? `${member.id}: export missing` : `${member.id}: missing ${member.missing}, extra ${member.extra}, applied-not-committed ${member.appliedNotCommitted}`)).join('; ')}` : 'no export',
    scenarioId: sid, status: !comparison || model.members.some((member) => member.missingExport) ? STATUS.UNKNOWN : pass(model.ok),
  });

  // Values: a seeded sample of committed records read back from every member.
  const committed = accepted.filter((attempt) => attempt.outcome === OUTCOME.COMMITTED && attempt.path);
  const sample = [];
  const pool_ = [...committed];
  while (sample.length < Math.min(plan.valueSample, pool_.length)) sample.push(pool_.splice(Math.floor(random() * pool_.length), 1)[0]);
  const bad = [];
  await pool(sample, 6, async (attempt) => {
    const reads = await readEverywhere(ctx.http, ctx.target, attempt.path);
    const values = compareExpected(reads, expectedRecord({ message: attempt.message, organization: attempt.organization, proposalId: attempt.id, wallet: attempt.wallet }));
    const across = compareAcrossNodes(reads);
    if (!values.equal || !across.equal) bad.push({ across: across.differing.slice(0, 2), mismatches: values.mismatches.slice(0, 3), path: attempt.path });
  });
  await ctx.run.writeJson(`edge/${sid}-values.json`, { bad, sampled: sample.length });
  ctx.run.assert({
    assertionId: 'values.sample', evidence: `edge/${sid}-values.json`,
    expected: `a seeded sample of ${Math.min(plan.valueSample, committed.length)} committed records holds exactly the submitted values, identical on every member`,
    observed: `${sample.length - bad.length}/${sample.length} exact${bad.length ? `; first: ${JSON.stringify(bad[0]).slice(0, 200)}` : ''}`,
    scenarioId: sid, status: sample.length === 0 ? STATUS.UNKNOWN : pass(bad.length === 0),
  });
}

// ---------------------------------------------------------------------------------------
// Reports

function renderSteps(title, steps) {
  const ms = (value) => (value === null || value === undefined ? '–' : `${value}`);
  const lines = [
    `# ${title}`, '',
    '| Step | Offered/s | Sent | Accepted/s | Committed/s | Refused | Client-bound | Answer p50/p95/p99 ms | Commit p50/p95/p99 ms | Max pending | Governor | Packing (per batch) | Leader CPU mean/max % | First stage to fill | Healthy | Reasons |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const step of steps) {
    const s = step.final ?? step.stats;
    const leaderCpu = step.cpu?.[step.leaderId];
    lines.push(`| ${step.label} | ${step.rate} | ${s.sent} | ${round1(s.acceptedRate)} | ${round1(s.committedRate) ?? '–'} | ${s.governed + s.other}${Object.keys(s.codes).length ? ` (${Object.entries(s.codes).map(([key, value]) => `${key}×${value}`).join(', ')})` : ''} | ${s.clientBound} | ${ms(s.answerLatencyMs.p50)}/${ms(s.answerLatencyMs.p95)}/${ms(s.answerLatencyMs.p99)} | ${ms(s.commitLatencyMs.p50)}/${ms(s.commitLatencyMs.p95)}/${ms(s.commitLatencyMs.p99)} (n=${s.commitLatencyMs.count}${s.commitCensored ? `, ${s.commitCensored} censored` : ''}) | ${s.maxPending} | ${Object.entries(s.governor).map(([key, value]) => `${key}:${value}`).join(' ')} | ${step.packing?.meanBatch ?? '–'} | ${leaderCpu ? `${leaderCpu.mean}/${leaderCpu.max}` : '–'} | ${step.attribution.first ? `${step.attribution.first.stage} (peak ${step.attribution.first.peak})` : 'none above threshold'} | ${step.verdict.healthy ? 'yes' : '**no**'} | ${step.verdict.reasons.map((reason) => `${reason.kind}: ${reason.detail}`).join('; ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

async function writeStepReport(ctx, sid, title, steps, extra = {}) {
  await ctx.run.writeJson(`edge/${sid}-steps.json`, { steps: steps.map(({ samplesForStats, ...rest }) => rest), ...extra });
  await writeFile(`${ctx.run.dir}/edge/${sid}.md`, renderSteps(title, steps));
}

// ---------------------------------------------------------------------------------------
// Stage runner shared by S0-S2

async function stage(base, params, sid, { after = null, body, title }) {
  const plan = edgePlan(params);
  await guarded(base, params, sid, async (ctx) => {
    ctx.recoveryMs ??= 180_000;
    const pre = await gateSettled(ctx, sid, 'before');
    if (!pre.settled) return;
    const settings = edgeSettings(await memberConfigs(ctx));
    await ctx.run.writeJson(`edge/${sid}-settings.json`, { plan, settings });
    const baseline = await queueSnapshots(ctx);
    const pidsBefore = await Promise.all(ctx.target.nodes.map(ctx.processState ?? processState));
    const logOffsets = await Promise.all(ctx.target.nodes.map((node) => logSize(ctx, node.id)));
    const random = prng(`${ctx.seed}/${sid}`);
    const leaderUrl = pre.leader.url;
    const leaderId = ctx.target.nodes.find((node) => node.url === leaderUrl)?.id ?? null;
    const phase = { index: -1, label: 'setup' };
    const sampler = startSampler(ctx, { leaderUrl, phase });
    const tracker = commitTracker(ctx, leaderUrl);
    const run = { attempts: [], leaderId, leaderUrl, phase, plan, random, sampler, settings, steps: [], stop: stopFile(ctx), tracker };
    let proceed = false;
    try {
      try {
        proceed = (await body(ctx, run)) !== false;
      } finally {
        // A guard trip or a refused precondition skips the commit grace; otherwise tracked writes get 30 s.
        const trackerResult = await tracker.stop(proceed ? 30_000 : 0);
        phase.label = 'drain';
        phase.index = -2;
        for (const step of run.steps) {
          step.samplesForStats = sampler.samples.filter((sample) => sample.phase === step.label);
          step.final = finalStats(step, run.attempts, plan);
          step.packing = packingOf(step.samplesForStats);
          step.cpu = cpuOf(step.samplesForStats);
          step.leaderId = leaderId;
        }
        await ctx.run.event('edge.traffic.end', { attempts: run.attempts.length, censoredCommits: trackerResult.censored, trackerPolls: trackerResult.polls });
        if (run.steps.length) await writeStepReport(ctx, sid, typeof title === 'function' ? title(run) : title, run.steps);
      }
      if (proceed && after) await after(ctx, run);
      if (proceed && run.attempts.length) await prove(ctx, sid, { attempts: run.attempts, baseline, logOffsets, pidsBefore, plan, random });
    } finally {
      await sampler.stop();
    }
  }, edgeGuard(params));
}

function assertGoverned(ctx, sid, attempts) {
  const byAnswer = {};
  for (const attempt of attempts) {
    const key = `${attempt.httpStatus}${attempt.errorCode ? ` ${attempt.errorCode}` : ''}`;
    byAnswer[key] = (byAnswer[key] ?? 0) + 1;
  }
  const ungoverned = attempts.filter((attempt) => answerClass(attempt) === 'other' || answerClass(attempt) === 'transport');
  ctx.run.assert({
    assertionId: 'answers.governed', evidence: 'ledger.ndjson',
    expected: 'every answer is 200/202, or a governed refusal (429/503 with a code): no other 4xx, no 5xx, no transport failure',
    observed: `${attempts.length} attempts: ${Object.entries(byAnswer).map(([key, count]) => `${key}×${count}`).join(', ')}${ungoverned.length ? `; first ungoverned: ${String(ungoverned[0].body ?? '').slice(0, 160)}` : ''}`,
    scenarioId: sid, status: attempts.length === 0 ? STATUS.UNKNOWN : pass(ungoverned.length === 0),
  });
}

// ---------------------------------------------------------------------------------------
// S0 calibration: a known, configured limit must be the only thing the ladder reports, with its own
// contract. The limit is the ingress rate limiter's per-wallet write bucket (write.rps, burst 2x): one
// wallet offers twice its rate. The per-client and global buckets are set far above the harness's own
// traffic (status polls, reconciliation, value reads and the strict exporter's segment reads all come
// from this host), so only the wallet bucket can refuse.

export async function edgeCalibration(base, params) {
  const sid = 'E0';
  await stage(base, { rates: [40], stepSeconds: 60, wallets: 1, ...params }, sid, { title: 'E0 calibration: per-wallet write rate limit', body: async (ctx, run) => {
    const leaderSettings = run.settings.find((entry) => entry.id === run.leaderId) ?? run.settings[0];
    const maxWriteRps = Number(params.maxLimiterRps ?? 25);
    const harnessFloor = Number(params.minHarnessRps ?? 1_000);
    const configured = run.settings.every((entry) => entry.rateLimit.enabled && entry.rateLimit.writeRps > 0 && entry.rateLimit.writeRps <= maxWriteRps
      && entry.rateLimit.rps >= harnessFloor && entry.rateLimit.globalRps >= harnessFloor);
    ctx.run.assert({
      assertionId: 'limiter.configured', evidence: `edge/${sid}-settings.json`,
      expected: `every member runs the rate limiter with write.rps ≤ ${maxWriteRps} per wallet, and per-client and global limits ≥ ${harnessFloor}/s so the harness itself is never throttled (launch with OAK_RATE_LIMIT_ENABLED=true OAK_RATE_LIMIT_WRITE_RPS=20 OAK_RATE_LIMIT_REQUESTS_PER_SECOND=5000 OAK_RATE_LIMIT_BURST_SIZE=5000 OAK_RATE_LIMIT_GLOBAL_RPS=5000)`,
      observed: run.settings.map((entry) => `${entry.id}: ${entry.rateLimit.enabled ? 'on' : 'off'} write ${entry.rateLimit.writeRps}/s/wallet, client ${entry.rateLimit.rps}/s burst ${entry.rateLimit.burst}, global ${entry.rateLimit.globalRps}/s`).join('; '),
      scenarioId: sid, status: pass(configured),
    });
    if (!configured) return false;
    const signers = loadSigners(ctx, 'E0', run.plan.wallets);
    if (!(await registerLoadWallets(ctx, sid, signers))) return false;
    const choose = walletChooser(run.random, signers.length, 'hot');
    const rate = run.plan.rates[0];
    const step = await runPhase(ctx, { ...run, choose, index: 0, label: `E0@${rate}`, organization: `edge-e0-${ctx.run.id.slice(-4)}`, rate, seconds: run.plan.stepSeconds, signers, walletHeader: true });
    run.steps.push(step);

    assertGoverned(ctx, sid, run.attempts);
    const refused = run.attempts.filter((attempt) => answerClass(attempt) !== 'accepted');
    const contract = refused.filter((attempt) => attempt.httpStatus === 429 && attempt.errorCode === 'rate_limit_exceeded' && attempt.rateLimit !== null);
    ctx.run.assert({
      assertionId: 'limiter.contract', evidence: 'ledger.ndjson', expected: 'every refusal is 429 rate_limit_exceeded carrying X-RateLimit-Limit, and there is at least one',
      observed: `${contract.length}/${refused.length} refusals match${refused.length && contract.length !== refused.length ? `; first other: ${refused.find((attempt) => !contract.includes(attempt))?.httpStatus} ${refused.find((attempt) => !contract.includes(attempt))?.errorCode}` : ''}`,
      scenarioId: sid, status: refused.length === 0 ? STATUS.UNKNOWN : pass(contract.length === refused.length),
    });
    const writeRps = leaderSettings.rateLimit.writeRps;
    const ceiling = (writeRps + (2 * writeRps) / step.stats.elapsedS) * 1.15;
    ctx.run.assert({
      assertionId: 'limiter.rate', evidence: `edge/${sid}-steps.json`, expected: `accepted rate between 0.75 × ${writeRps}/s and ${round1(ceiling)}/s (the wallet's write limit plus its burst of ${2 * writeRps}, 15% tolerance)`,
      observed: `${round1(step.stats.acceptedRate)}/s accepted of ${rate}/s offered`, scenarioId: sid, status: pass(step.stats.acceptedRate >= 0.75 * writeRps && step.stats.acceptedRate <= ceiling),
    });
    const kinds = step.verdict.reasons.map((reason) => reason.kind);
    ctx.run.assert({
      assertionId: 'limiter.attributed', evidence: `edge/${sid}.md`, expected: 'the ladder reports the step unhealthy for refusals only (not backlog, commit latency, client-bound or errors), and no queue stage filled: the limit is placed at the ingress',
      observed: `reasons: ${kinds.join(', ') || 'none'}; first stage above threshold: ${step.attribution.first?.stage ?? 'none'}`, scenarioId: sid,
      status: pass(kinds.length === 1 && kinds[0] === 'refusals' && !step.attribution.first),
    });
    return true;
  } });
}

// ---------------------------------------------------------------------------------------
// S1 throughput knee: offered rates rise step by step; the first unhealthy step ends the ladder.

export async function edgeThroughputKnee(base, params) {
  const sid = 'E1';
  await stage(base, { rates: [25, 50, 100, 200, 400], stepSeconds: 60, wallets: 128, ...params }, sid, {
    title: (run) => `E1 throughput knee (verify on apply: ${run.settings[0]?.verifyOnApply})`,
    body: async (ctx, run) => {
    const unlimited = run.settings.every((entry) => !entry.rateLimit.enabled);
    ctx.run.assert({
      assertionId: 'limiter.off', evidence: `edge/${sid}-settings.json`, expected: 'the rate limiter is disabled on every member (the knee must be the pipeline\'s, not the limiter\'s)',
      observed: run.settings.map((entry) => `${entry.id}: ${entry.rateLimit.enabled ? 'on' : 'off'}`).join(' '), scenarioId: sid, status: pass(unlimited),
    });
    if (!unlimited) return false;
    ctx.run.assert({
      assertionId: 'arm', evidence: `edge/${sid}-settings.json`, kind: 'diagnostic', expected: 'the arm this run measures (verify.signatures.on.apply, max.message.batch, max.pending.messages)',
      observed: run.settings.map((entry) => `${entry.id}: verifyOnApply=${entry.verifyOnApply} batch=${entry.queue.batch} maxPendingMessages=${entry.queue.maxPendingMessages}`).join('; '), scenarioId: sid, status: STATUS.PASS,
    });
    const signers = loadSigners(ctx, 'E1', run.plan.wallets);
    if (!(await registerLoadWallets(ctx, sid, signers))) return false;
    const choose = walletChooser(run.random, signers.length, run.plan.distribution);
    const organization = `edge-e1-${ctx.run.id.slice(-4)}`;
    for (const [index, rate] of run.plan.rates.entries()) {
      const step = await runPhase(ctx, { ...run, choose, index, label: `E1@${rate}`, organization, rate, seconds: run.plan.stepSeconds, signers });
      run.steps.push(step);
      if (step.result.stoppedEarly || !step.verdict.healthy) break;
    }
    assertGoverned(ctx, sid, run.attempts);
    const healthy = run.steps.filter((step) => step.verdict.healthy);
    const knee = run.steps.find((step) => !step.verdict.healthy);
    ctx.run.assert({
      assertionId: 'knee', evidence: `edge/${sid}.md`, kind: 'diagnostic',
      expected: 'the last healthy step and the first unhealthy one, with the reasons and the first stage whose queue filled',
      observed: `${healthy.length ? `last healthy ${healthy.at(-1).rate}/s (committed ${round1(healthy.at(-1).stats.committedRate)}/s)` : 'no healthy step'}; ${knee ? `knee at ${knee.rate}/s: ${knee.verdict.reasons.map((reason) => reason.kind).join(', ')}; first to fill: ${knee.attribution.first?.stage ?? 'none above threshold'}` : 'no knee within the budget'}`,
      scenarioId: sid, status: STATUS.PASS,
    });
    return true;
  } });
}

// ---------------------------------------------------------------------------------------
// S2 hot wallet vs spread: the same offered rate from one wallet, then from many. Does the packer
// form multi-proposal batches, and what does one wallet's queue cost in latency and throughput?

export async function edgeHotWallet(base, params) {
  const sid = 'E2';
  const spread = Number(params.spreadWallets ?? 300);
  await stage(base, { rates: [Number(params.rate ?? 100)], stepSeconds: 60, wallets: spread, ...params }, sid, {
    after: async (ctx, run) => hotWalletFindings(ctx, sid, run),
    title: 'E2 hot wallet vs spread',
    body: async (ctx, run) => {
    const unlimited = run.settings.every((entry) => !entry.rateLimit.enabled);
    ctx.run.assert({
      assertionId: 'limiter.off', evidence: `edge/${sid}-settings.json`, expected: 'the rate limiter is disabled on every member (its per-wallet bucket would refuse a hot wallet)',
      observed: run.settings.map((entry) => `${entry.id}: ${entry.rateLimit.enabled ? 'on' : 'off'}`).join(' '), scenarioId: sid, status: pass(unlimited),
    });
    if (!unlimited) return false;
    const signers = loadSigners(ctx, 'E2', spread);
    if (!(await registerLoadWallets(ctx, sid, signers))) return false;
    const rate = run.plan.rates[0];
    const organization = `edge-e2-${ctx.run.id.slice(-4)}`;
    const phases = [
      { choose: walletChooser(run.random, signers.length, 'hot'), label: `E2-hot@${rate}` },
      { choose: walletChooser(run.random, signers.length, 'uniform'), label: `E2-spread${spread}@${rate}` },
    ];
    for (const [index, entry] of phases.entries()) {
      if (index > 0) {
        // Cool down: queues back to baseline before the next phase, so the phases do not overlap.
        const started = Date.now();
        while (Date.now() - started < 120_000) {
          const snapshot = await queueSnapshots(ctx, [ctx.target.nodes.find((node) => node.url === run.leaderUrl)?.id ?? 0]);
          if ((snapshot[0]?.data?.pendingCount ?? 1) === 0) break;
          await sleep(1_000);
        }
      }
      const step = await runPhase(ctx, { ...run, choose: entry.choose, index, label: entry.label, organization, rate, seconds: run.plan.stepSeconds, signers });
      run.steps.push(step);
      if (step.result.stoppedEarly) break;
    }
    assertGoverned(ctx, sid, run.attempts);
    return true;
  } });
}

// Per phase, once the stage's samples are final: proposals per packed batch and commit latency.
function hotWalletFindings(ctx, sid, run) {
  const [hot, spread] = run.steps;
  if (!hot || !spread) {
    ctx.run.assert({ assertionId: 'phases', expected: 'both phases (hot, spread) ran', observed: `${run.steps.length} phase(s)`, scenarioId: sid, status: STATUS.UNKNOWN });
    return;
  }
  const describe = (step) => `${step.label}: ${step.packing.meanBatch ?? '?'} proposals/batch (${step.packing.drained ?? '?'} in ${step.packing.batches ?? '?'}), commit p50/p95 ${step.final.commitLatencyMs.p50 ?? '?'}/${step.final.commitLatencyMs.p95 ?? '?'} ms, committed ${round1(step.stats.committedRate) ?? '?'}/s`;
  ctx.run.assert({
    assertionId: 'packing.engaged', evidence: `edge/${sid}.md`, kind: 'diagnostic',
    expected: 'with one hot wallet the packer forms multi-proposal batches (mean > 1.5 per batch); spread over many wallets it mostly does not',
    observed: `${describe(hot)}; ${describe(spread)}`, scenarioId: sid,
    status: hot.packing.meanBatch === null ? STATUS.UNKNOWN : pass(hot.packing.meanBatch > 1.5),
  });
  ctx.run.assert({
    assertionId: 'hot-wallet.cost', evidence: `edge/${sid}.md`, kind: 'diagnostic',
    expected: 'one hot wallet commits as fast as many wallets at the same offered rate (commit p95 within 2x, committed rate within 10%)',
    observed: `hot p95 ${hot.final.commitLatencyMs.p95 ?? '?'} ms vs spread ${spread.final.commitLatencyMs.p95 ?? '?'} ms; committed ${round1(hot.stats.committedRate) ?? '?'}/s vs ${round1(spread.stats.committedRate) ?? '?'}/s`,
    scenarioId: sid,
    status: hot.final.commitLatencyMs.p95 === null || spread.final.commitLatencyMs.p95 === null || hot.stats.committedRate === null || spread.stats.committedRate === null ? STATUS.UNKNOWN
      : pass(hot.final.commitLatencyMs.p95 <= 2 * Math.max(spread.final.commitLatencyMs.p95, 250) && hot.stats.committedRate >= 0.9 * spread.stats.committedRate),
  });
}

// ---------------------------------------------------------------------------------------
// S6 history: one steady rate for many minutes, reported per window. The leader keeps every proposal
// of the processed retention window (processed.retention.ms, 10 min) and re-serializes all of them on
// each queue-persistence flush, inline on whichever thread trips the flush batch (an HTTP request, a
// verifier, the durability callback) or on the flusher thread every interval. This stage separates time
// from rate: at a constant rate, does the flush outgrow its interval, what waits for it, and does the
// cost plateau once the retention window is full? The traffic stops early only on an ungoverned answer,
// more than half refused, or commit p95 above 30 s (or the guard, or STOP).

export async function edgeHistory(base, params) {
  const sid = 'E6';
  const rate = Number(params.rate ?? 60);
  const durationSeconds = Number(params.durationSeconds ?? 720);
  const windowSeconds = Number(params.windowSeconds ?? 60);
  const budget = requireHistoryBudget({
    durationSeconds, inFlight: Number(params.maxInFlight ?? 64), messageBytes: Number(params.messageBytes ?? 128), rate, wallets: Number(params.wallets ?? 128), windowSeconds,
  });
  const severe = { commitP95Ms: Number(params.severeCommitP95Ms ?? 30_000), refusalFraction: Number(params.severeRefusalFraction ?? 0.5) };
  await stage(base, { wallets: 128, ...params, rates: [rate], stepSeconds: Math.min(windowSeconds, 120) }, sid, {
    after: async (ctx, run) => historyFindings(ctx, sid, run, { durationSeconds, rate }),
    title: `E6 history: ${rate} writes/s for ${durationSeconds} s`,
    body: async (ctx, run) => {
      const unlimited = run.settings.every((entry) => !entry.rateLimit.enabled);
      ctx.run.assert({
        assertionId: 'limiter.off', evidence: `edge/${sid}-settings.json`, expected: 'the rate limiter is disabled on every member',
        observed: run.settings.map((entry) => `${entry.id}: ${entry.rateLimit.enabled ? 'on' : 'off'}`).join(' '), scenarioId: sid, status: pass(unlimited),
      });
      if (!unlimited) return false;
      const signers = loadSigners(ctx, 'E6', run.plan.wallets);
      if (!(await registerLoadWallets(ctx, sid, signers))) return false;
      const choose = walletChooser(run.random, signers.length, run.plan.distribution);
      const organization = `edge-e6-${ctx.run.id.slice(-4)}`;
      for (let index = 0; index < budget.windows; index += 1) {
        const seconds = Math.min(windowSeconds, durationSeconds - index * windowSeconds);
        const step = await runPhase(ctx, { ...run, choose, index, label: `E6@${rate}/m${String(index + 1).padStart(2, '0')}`, organization, rate, seconds, signers });
        run.steps.push(step);
        if (step.result.stoppedEarly) break;
        const refused = step.stats.sent ? (step.stats.governed + step.stats.other) / step.stats.sent : 0;
        const reason = step.verdict.reasons.some((entry) => entry.kind === 'errors') ? 'ungoverned answers'
          : (refused > severe.refusalFraction ? `${Math.round(refused * 100)}% refused` : (step.stats.commitLatencyMs.p95 > severe.commitP95Ms ? `commit p95 ${step.stats.commitLatencyMs.p95} ms` : null));
        if (reason) {
          await ctx.run.event('edge.history.stopped', { reason, window: step.label });
          break;
        }
      }
      assertGoverned(ctx, sid, run.attempts);
      return true;
    },
  });
}

function historyFindings(ctx, sid, run, { durationSeconds, rate }) {
  const leader = run.settings.find((entry) => entry.id === run.leaderId) ?? run.settings[0];
  const intervalMs = leader?.queue?.persistenceFlushIntervalMs ?? 1_000;
  const retentionMs = leader?.queue?.processedRetentionMs ?? 600_000;
  const windows = run.steps.map((step) => ({
    answer: step.final.answerLatencyMs, commit: step.final.commitLatencyMs, committedRate: step.stats.committedRate, cpu: step.cpu?.[run.leaderId] ?? null,
    governor: step.stats.governor, healthy: step.verdict.healthy, label: step.label, reasons: step.verdict.reasons.map((reason) => reason.kind), ...historyWindow(step.samplesForStats ?? []),
  }));
  const allSamples = run.steps.flatMap((step) => step.samplesForStats ?? []);
  const fit = flushFit(allSamples);
  ctx.edgeHistory = { fit, intervalMs, retentionMs, windows };
  const unknown = (value) => value === null || value === undefined;

  ctx.run.assert({
    assertionId: 'history.flush-cost', evidence: `edge/${sid}-history.md`, kind: 'diagnostic',
    expected: 'the leader\'s persistence flush time does not grow with the proposals it retains (a fit near 0 µs per retained proposal)',
    observed: fit ? `${fit.usPerProposal} µs per retained proposal over ${fit.points} samples; last flush ${windows.at(-1)?.flushLastMaxMs ?? '?'} ms at ${windows.at(-1)?.retained ?? '?'} retained` : 'no flush samples',
    scenarioId: sid, status: fit ? pass(fit.usPerProposal < 1) : STATUS.UNKNOWN,
  });
  const over = windows.find((window) => Number.isFinite(window.flushLastMaxMs) && window.flushLastMaxMs > intervalMs);
  ctx.run.assert({
    assertionId: 'history.flush-within-interval', evidence: `edge/${sid}-history.md`, kind: 'diagnostic',
    expected: `every persistence flush finishes within its interval (${intervalMs} ms)`,
    observed: over ? `first over in ${over.label}: ${over.flushLastMaxMs} ms at ${over.retained ?? '?'} retained` : `slowest flush ${Math.max(...windows.map((window) => window.flushLastMaxMs ?? 0))} ms`,
    scenarioId: sid, status: windows.every((window) => unknown(window.flushLastMaxMs)) ? STATUS.UNKNOWN : pass(!over),
  });
  const stalled = windows.filter((window) => Number.isFinite(window.answer.max) && window.answer.max > 100);
  ctx.run.assert({
    assertionId: 'history.answers-unblocked', evidence: `edge/${sid}-history.md`, kind: 'diagnostic',
    expected: 'no HTTP answer waits on a flush: the slowest answer of every window under 100 ms',
    observed: stalled.length ? `${stalled.length}/${windows.length} windows; worst ${Math.max(...stalled.map((window) => window.answer.max))} ms (${stalled.map((window) => `${window.label.split('/').pop()}:${window.answer.max}`).join(' ')})` : `slowest answer ${Math.max(...windows.map((window) => window.answer.max ?? 0))} ms`,
    scenarioId: sid, status: windows.length ? pass(stalled.length === 0) : STATUS.UNKNOWN,
  });
  const firstP95 = windows[0]?.commit?.p95;
  const lastP95 = windows.at(-1)?.commit?.p95;
  ctx.run.assert({
    assertionId: 'history.latency-stable', evidence: `edge/${sid}-history.md`, kind: 'diagnostic',
    expected: 'at a constant rate, commit p95 of the last window within 1.5x of the first',
    observed: `first ${firstP95 ?? '?'} ms, last ${lastP95 ?? '?'} ms (p99 ${windows[0]?.commit?.p99 ?? '?'} → ${windows.at(-1)?.commit?.p99 ?? '?'} ms)`,
    scenarioId: sid, status: unknown(firstP95) || unknown(lastP95) ? STATUS.UNKNOWN : pass(lastP95 <= 1.5 * Math.max(firstP95, 250)),
  });
  const coversRetention = durationSeconds * 1_000 >= retentionMs + 120_000 && windows.length >= 3;
  const tail = windows.slice(-2).map((window) => window.retained).filter(Number.isFinite);
  const growth = tail.length === 2 && tail[0] > 0 ? (tail[1] - tail[0]) / tail[0] : null;
  ctx.run.assert({
    assertionId: 'history.plateau', evidence: `edge/${sid}-history.md`, kind: 'diagnostic',
    expected: `once the retention window (${retentionMs / 1_000} s) is full, the retained proposals stop growing (last two windows within 5%)`,
    observed: coversRetention ? (growth === null ? 'no retained counts' : `retained ${tail.join(' → ')} (${(growth * 100).toFixed(1)}%), ${rate}/s × ${retentionMs / 1_000} s ≈ ${Math.round((rate * retentionMs) / 1_000)} expected`) : `the run (${durationSeconds} s) does not outlast the retention window by 2 min`,
    scenarioId: sid, status: !coversRetention || growth === null ? STATUS.UNKNOWN : pass(Math.abs(growth) <= 0.05),
  });

  const md = (value) => (value === null || value === undefined ? '–' : `${value}`);
  const lines = [
    `# E6 history: ${rate} writes/s for ${durationSeconds} s`, '',
    `Flush interval ${intervalMs} ms, processed retention ${retentionMs / 1_000} s. Fit: ${fit ? `${fit.usPerProposal} µs per retained proposal (${fit.points} samples)` : 'n/a'}.`, '',
    '| Window | Committed/s | Retained (end) | Slowest flush ms | Flushes | Persist buffer peak | In flight peak | Answer p50/p99/max ms | Commit p50/p95/p99 ms | Follower lag max (log bytes) | Leader CPU mean/max % | Governor | Healthy |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...windows.map((window) => `| ${window.label} | ${md(round1(window.committedRate))} | ${md(window.retained)} | ${md(window.flushLastMaxMs)} | ${md(window.flushes)} | ${md(window.persistPendingPeak)} | ${md(window.backpressurePeak)} | ${md(window.answer.p50)}/${md(window.answer.p99)}/${md(window.answer.max)} | ${md(window.commit.p50)}/${md(window.commit.p95)}/${md(window.commit.p99)} | ${md(window.followerLagMaxBytes)} | ${window.cpu ? `${window.cpu.mean}/${window.cpu.max}` : '–'} | ${Object.entries(window.governor).map(([key, value]) => `${key}:${value}`).join(' ')} | ${window.healthy ? 'yes' : `no (${window.reasons.join(', ')})`} |`),
  ];
  return Promise.all([
    ctx.run.writeJson(`edge/${sid}-history.json`, ctx.edgeHistory),
    writeFile(`${ctx.run.dir}/edge/${sid}-history.md`, `${lines.join('\n')}\n`),
  ]);
}

export const SCENARIOS = Object.freeze({
  'edge-calibration': edgeCalibration,
  'edge-history': edgeHistory,
  'edge-hot-wallet': edgeHotWallet,
  'edge-throughput-knee': edgeThroughputKnee,
});
