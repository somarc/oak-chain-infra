// P8 low-rate soak (risk class B, long), charter §7 phase 8 and orientation Track J: one client, one write
// every 5–15 s, up to 2,000 writes or 4 hours, 0–1% small binaries, one unique namespace, no concurrent GC.
// Every accepted operation is reconciled as it happens (its terminal outcome, then its node on every
// member); a background sampler reads health and role every 5 s, queues every 10 s and resources every
// 30 s (file descriptors every 5 min); the strict digest is taken every 15 minutes; at the end the queues
// must drain to their baseline (up to 30 min), and the history checker and the final digest judge the run.
// The abort guard (guard.mjs, charter §4.2) watches throughout, with unplanned validator exits as a trip.
//
// Abortable and resumable: `touch <run dir>/STOP`, or SIGINT/SIGTERM once, ends the writing at the next
// step; the run still drains, reconciles and writes its summary (soak/summary.json), and `soak.completed`
// is UNKNOWN. soak/state.json is rewritten as the soak goes (seed, namespace, every operation, digests);
// `--resume <that run dir>` continues it in a new run directory: same wallet and namespace, the remaining
// writes and duration, the earlier operations included in every check.

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { blobIdOf, FILE_DATA } from '../record.mjs';
import { blobEverywhere } from './blobs.mjs';
import { classifyOperation, fetchOperation, harnessSigner, OUTCOME, signedWriteForm } from './client.mjs';
import { DRAIN_GAUGES, guarded, queueSnapshots } from './destructive-scenarios.mjs';
import { STATUS } from './evidence.mjs';
import { gateSettled, logSize } from './fault-scenarios.mjs';
import { GuardAbort, sampleHostResources } from './guard.mjs';
import { logTextSince } from './observability-scenarios.mjs';
import { finishWithDigest, judge, outcomeCounts, prng, registerAll, settle, submitOp } from './ordering-scenarios.mjs';
import { waitPresentEverywhere } from './oracle.mjs';
import { BEACON_SIGNATURES, scanWarnErrors, slopePerHour } from './signals.mjs';

const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MIB = 1024 ** 2;
const SID = 'P8';

function brief(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// Charter §4.1 / §7 phase 8 bounds. A soak of more than 50 writes (the class B functional budget) must
// pace at least 5 s between writes; binaries stay at most 1% and at most the small fixture size.
export const SOAK_BUDGET = Object.freeze({ binaryBytes: 6_144, binaryPercent: 1, durationSeconds: 8 * 3_600, functionalOps: 50, maxWrites: 2_000, minIntervalSeconds: 5 });

export function soakPlan(params = {}) {
  const plan = {
    binaryBytes: Number(params.binaryBytes ?? 64),
    binaryOffset: params.binaryOffset === undefined ? null : Number(params.binaryOffset),
    binaryPercent: Number(params.binaryPercent ?? 1),
    durationSeconds: Number(params.durationSeconds ?? 4 * 3_600),
    maxIntervalSeconds: Number(params.maxIntervalSeconds ?? 15),
    maxWrites: Number(params.maxWrites ?? 2_000),
    minIntervalSeconds: Number(params.minIntervalSeconds ?? 5),
  };
  const fail = (message) => { throw new Error(`${SID} ${message} (charter §4.1, §7 phase 8)`); };
  if (!(plan.maxWrites > 0) || plan.maxWrites > SOAK_BUDGET.maxWrites) fail(`maxWrites is ${plan.maxWrites}; its budget is 1-${SOAK_BUDGET.maxWrites}`);
  if (!(plan.durationSeconds > 0) || plan.durationSeconds > SOAK_BUDGET.durationSeconds) fail(`durationSeconds is ${plan.durationSeconds}; its budget is up to ${SOAK_BUDGET.durationSeconds}`);
  if (!(plan.minIntervalSeconds >= 0) || plan.maxIntervalSeconds < plan.minIntervalSeconds) fail(`interval ${plan.minIntervalSeconds}-${plan.maxIntervalSeconds}s is not a range`);
  if (plan.maxWrites > SOAK_BUDGET.functionalOps && plan.minIntervalSeconds < SOAK_BUDGET.minIntervalSeconds) {
    fail(`paces writes ${plan.minIntervalSeconds}s apart; a soak of more than ${SOAK_BUDGET.functionalOps} writes waits at least ${SOAK_BUDGET.minIntervalSeconds}s`);
  }
  if (!(plan.binaryPercent >= 0) || plan.binaryPercent > SOAK_BUDGET.binaryPercent) fail(`binaryPercent is ${plan.binaryPercent}; its budget is 0-${SOAK_BUDGET.binaryPercent}`);
  if (!(plan.binaryBytes > 0) || plan.binaryBytes > SOAK_BUDGET.binaryBytes) fail(`binaryBytes is ${plan.binaryBytes}; the small fixture is at most ${SOAK_BUDGET.binaryBytes}`);
  // Write k (0-based) carries a binary when k ≡ offset (mod every); every = 100 / percent writes.
  plan.binaryEvery = plan.binaryPercent > 0 ? Math.ceil(100 / plan.binaryPercent) : 0;
  plan.binaryOffset ??= plan.binaryEvery ? plan.binaryEvery - 1 : 0;
  return plan;
}

export const isBinaryWrite = (plan, index) => plan.binaryEvery > 0 && index % plan.binaryEvery === plan.binaryOffset % plan.binaryEvery;

const configValue = (json, pidSuffix, id) => (json?.pids ?? []).find((entry) => String(entry.pid).endsWith(pidSuffix))?.attributes?.find((attribute) => attribute.id === id)?.value;

async function gcState(http, target) {
  return Promise.all(target.nodes.map(async (node) => {
    const response = await http.request(`${node.url}/v1/gc/status`);
    const g = response.json ?? {};
    return { binary: [g.binary?.lastMark ?? null, g.binary?.lastRelease ?? null], id: node.id, segment: [g.segment?.lastRun ?? null, g.segment?.generation ?? null], status: response.status };
  }));
}

// The strict digest on every member, retried until equal or the deadline (a follower may apply the last
// commit a moment after the leader reports it). Returns { equal, unknown, digest, attempts }.
async function periodicDigest(ctx, label, deadlineMs) {
  const exporter = ctx.exporter ?? await import('./exporter.mjs');
  const { launchedJarPath } = await import('./target.mjs');
  const started = Date.now();
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const results = await exporter.exportEverywhere(ctx.target, { jar: launchedJarPath(ctx.target).path, paths: ['/'] });
    const comparison = exporter.compareExports(results);
    if ((comparison.equal && !comparison.unknown.length) || Date.now() - started > deadlineMs) {
      return { at: new Date().toISOString(), attempts, digest: comparison.equal ? Object.values(comparison.digests)[0] : null, equal: comparison.equal, label, unknown: comparison.unknown };
    }
    await sleep(2_000);
  }
}

// Background sampler: role every healthMs, queues every queueMs, resources every resourceMs (FDs every fdMs).
function startSampler(ctx, { fdMs, healthMs, queueMs, resourceMs, sampleResources }) {
  const data = { fds: ctx.target.nodes.map(() => []), leaderless: 0, leaders: new Set(), pids: ctx.target.nodes.map(() => new Set()), queueMax: {}, queueMissing: 0, rss: ctx.target.nodes.map(() => []), samples: 0 };
  let stopped = false;
  let nextQueue = 0;
  let nextResource = 0;
  let nextFd = 0;
  const loop = (async () => {
    while (!stopped) {
      const now = Date.now();
      try {
        const roles = await Promise.all(ctx.target.nodes.map(async (node) => String((await ctx.http.request(`${node.url}/health`, { timeout: 2_000 })).json?.currentRole ?? '').toUpperCase()));
        const leaders = roles.map((role, id) => (role === 'LEADER' ? id : null)).filter((id) => id !== null);
        if (leaders.length === 0) data.leaderless += 1;
        else data.leaders.add(leaders.join('+'));
        data.samples += 1;
        if (now >= nextQueue) {
          nextQueue = now + queueMs;
          for (const snap of await queueSnapshots(ctx)) {
            if (!snap.data) data.queueMissing += 1;
            else for (const gauge of DRAIN_GAUGES) if (typeof snap.data[gauge] === 'number') data.queueMax[gauge] = Math.max(data.queueMax[gauge] ?? 0, snap.data[gauge]);
          }
        }
        if (now >= nextResource) {
          nextResource = now + resourceMs;
          const includeFds = now >= nextFd;
          if (includeFds) nextFd = now + fdMs;
          const sample = await sampleResources(ctx.target, { includeFds, includeRootSize: false }).catch(() => null);
          for (const member of sample?.members ?? []) {
            if (member.pid) data.pids[member.id]?.add(member.pid);
            if (typeof member.rssBytes === 'number') data.rss[member.id]?.push({ t: now, v: member.rssBytes });
            if (includeFds && typeof member.fdCount === 'number') data.fds[member.id]?.push({ t: now, v: member.fdCount });
          }
          await ctx.run.appendSample({ at: new Date(now).toISOString(), kind: 'soak.resources', roles, sample });
        }
      } catch (error) {
        await ctx.run.event('soak.sampler.error', { message: error.message });
      }
      await sleep(Math.max(10, healthMs - (Date.now() - now)));
    }
  })();
  return { data, async stop() { stopped = true; await loop; return data; } };
}

async function loadResume(dir) {
  if (!dir) return null;
  const file = path.join(String(dir), 'soak', 'state.json');
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`--resume ${dir}: cannot read ${file} (${error.message})`);
  }
}

export async function lowRateSoak(base, params) {
  const plan = soakPlan(params);
  if (base.target.isLegacyRoot) throw new Error(`${SID} refuses the long-lived legacy root ${base.target.runtimeRoot}: charter §3.2 excludes soak profiles there`);
  const prior = await loadResume(base.inputs?.resume);
  if (prior && prior.completed) throw new Error(`--resume ${base.inputs.resume}: that soak already completed`);
  const healthMs = Number(params.healthSeconds ?? 5) * 1_000;
  const queueMs = Number(params.queueSeconds ?? 10) * 1_000;
  const resourceMs = Number(params.resourcesSeconds ?? 30) * 1_000;
  const fdMs = Number(params.fdSeconds ?? 300) * 1_000;
  const digestMs = Number(params.digestSeconds ?? 900) * 1_000;
  const drainMs = Number(params.drainSeconds ?? 1_800) * 1_000;
  const warmupMs = Number(params.slopeWarmupSeconds ?? 1_800) * 1_000;
  const rssMax = Number(params.rssSlopeMaxMiBPerHour ?? 128);
  const fdMax = Number(params.fdSlopeMaxPerHour ?? 5);
  const allow = params.allowWarn ?? BEACON_SIGNATURES;
  const sampleResources = base.resources ?? sampleHostResources;

  await guarded(base, params, SID, async (ctx) => {
    const seed = prior?.seed ?? ctx.seed;
    const organization = prior?.organization ?? `P8${randomBytes(3).toString('hex')}`;
    const signer = harnessSigner(`${seed}/${SID}`);
    const rand = prng(`${seed}/${SID}/${prior?.writesDone ?? 0}`);
    const clockOffset = prior?.clockEndMs ?? 0;
    const baseClock = ctx.clock;
    ctx.clock = () => clockOffset + baseClock();
    if (prior) ctx.history.push(...prior.ops);
    const binaries = new Map(Object.entries(prior?.binaries ?? {}).map(([id, hex]) => [id, Buffer.from(hex, 'hex')]));
    const digests = [...(prior?.digests ?? [])];
    const reconciled = { ...(prior?.reconciled ?? { committed: 0, visible: 0 }) };
    const budgetMs = plan.durationSeconds * 1_000 - (prior?.elapsedMs ?? 0);
    let writesDone = prior?.writesDone ?? 0;
    let stopReason = null;
    const stopFile = path.join(ctx.run.dir, 'STOP');
    const onSignal = (signal) => { stopReason ??= `operator (${signal})`; };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    await ctx.run.event('scenario.start', { organization, plan, resumedFrom: base.inputs?.resume ?? null, scenarioId: SID, stopFile, writesDone });

    const saveState = async (extra = {}) => ctx.run.writeJson('soak/state.json', {
      binaries: Object.fromEntries([...binaries].map(([id, bytes]) => [id, bytes.toString('hex')])), clockEndMs: ctx.clock(), completed: false,
      digests, elapsedMs: (prior?.elapsedMs ?? 0) + (Date.now() - started), ops: ctx.history, organization, plan, reconciled, resumedFrom: base.inputs?.resume ?? null, seed, writesDone, ...extra,
    });
    const started = Date.now();
    let sampler = null;
    try {
      const pre = await gateSettled(ctx, SID, 'before-soak');
      if (!pre.settled) return;

      // Precondition: no GC may run concurrently (charter §4.1, §7 phase 8): segment and binary GC disabled.
      const configs = await Promise.all(ctx.target.nodes.map(async (node) => (await ctx.http.request(`${node.url}/v1/config`)).json));
      const gc = configs.map((json, id) => ({ binary: configValue(json, 'BinaryGcTuningConfig', 'enabled'), id, segment: configValue(json, 'RevisionGcTuningConfig', 'enabled') }));
      const gcOff = gc.every((entry) => String(entry.segment) === 'false' && String(entry.binary) === 'false');
      ctx.run.assert({
        assertionId: 'gc.disabled', evidence: 'samples.ndjson', expected: 'segment and binary GC disabled on every member (launch with OAK_GC_ENABLED=false OAK_GC_BINARY_ENABLED=false)',
        observed: gc.map((entry) => `${entry.id}: segment ${entry.segment ?? '?'} binary ${entry.binary ?? '?'}`).join(' | '), scenarioId: SID,
        status: params.requireGcDisabled === false ? STATUS.PASS : pass(gcOff), note: params.requireGcDisabled === false ? 'not required by this campaign (requireGcDisabled=false)' : '',
      });
      if (!gcOff && params.requireGcDisabled !== false) return;
      const gcBefore = await gcState(ctx.http, ctx.target);
      const queueBaseline = await queueSnapshots(ctx);
      const logOffsets = await Promise.all(ctx.target.nodes.map((node) => logSize(ctx, node.id)));
      if (!(await registerAll(ctx, SID, [signer]))) return;

      sampler = startSampler(ctx, { fdMs, healthMs, queueMs, resourceMs, sampleResources });
      let nextDigest = Date.now() + digestMs;
      let lastSave = 0;
      while (writesDone < plan.maxWrites && Date.now() - started < budgetMs && !stopReason) {
        try {
          ctx.checkpoint();
        } catch (error) {
          if (!(error instanceof GuardAbort)) throw error;
          stopReason = `abort guard: ${error.trip.reason}`;
          break;
        }
        if (existsSync(stopFile)) {
          stopReason = 'operator (STOP file)';
          break;
        }
        const index = writesDone;
        const message = `oak harness ${SID} ${index} ${ctx.run.id}`;
        let op;
        if (isBinaryWrite(plan, index)) {
          const bytes = randomBytes(plan.binaryBytes);
          const { file, form } = await signedWriteForm(ctx.http, ctx.target, ctx.run, { binary: bytes, message, organization, signer });
          op = await submitOp(ctx, { client: 'a', file, form, kind: 'write', label: `w${index}-binary`, signer });
          binaries.set(op.id, bytes);
        } else {
          op = await submitOp(ctx, { client: 'a', kind: 'write', label: `w${index}`, message, organization, signer });
        }
        await settle(ctx, op);
        writesDone += 1;
        if (op.outcome === OUTCOME.COMMITTED) {
          reconciled.committed += 1;
          const visible = await waitPresentEverywhere(ctx.http, ctx.target, op.path, { deadlineMs: ctx.convergenceMs, intervalMs: 250 });
          op.visibleEverywhere = visible.present;
          if (visible.present) reconciled.visible += 1;
        }
        await ctx.run.appendSample({ at: new Date().toISOString(), id: op.id, index, kind: 'soak.op', outcome: op.outcome, visible: op.visibleEverywhere ?? null });
        if (Date.now() >= nextDigest) {
          nextDigest = Date.now() + digestMs;
          digests.push(await periodicDigest(ctx, `periodic-${digests.length + 1}`, ctx.convergenceMs));
          await ctx.run.event('soak.digest', digests.at(-1));
        }
        if (Date.now() - lastSave > 60_000 || writesDone % 50 === 0) {
          lastSave = Date.now();
          await saveState();
        }
        const pauseMs = (plan.minIntervalSeconds + rand() * (plan.maxIntervalSeconds - plan.minIntervalSeconds)) * 1_000;
        const until = Date.now() + pauseMs;
        while (Date.now() < until && !stopReason && !existsSync(stopFile)) await sleep(Math.min(1_000, until - Date.now()));
      }
      const sampled = await sampler.stop();
      sampler = null;
      const writingMs = Date.now() - started;
      await ctx.run.event('soak.writes.end', { stopReason, writesDone, writingMs });

      // Final drain: every accepted operation terminal, queues back to their baseline.
      const drainStarted = Date.now();
      let open = ctx.history.filter((op) => op.accepted !== false && (!op.outcome || op.outcome === OUTCOME.UNKNOWN));
      while (open.length && Date.now() - drainStarted <= drainMs) {
        for (const op of open) {
          const { response } = await fetchOperation(ctx.http, ctx.target, op.id);
          const verdict = classifyOperation(response?.status === 200 ? response.json : null);
          if (verdict) Object.assign(op, { outcome: verdict.outcome, reason: verdict.reason ?? op.reason, returnedAt: ctx.clock() });
        }
        open = open.filter((op) => !op.outcome || op.outcome === OUTCOME.UNKNOWN);
        if (open.length) await sleep(2_000);
      }
      let drained = false;
      let residue = [];
      while (Date.now() - drainStarted <= drainMs) {
        const snaps = await queueSnapshots(ctx);
        residue = snaps.flatMap((entry) => (entry.data ? DRAIN_GAUGES.filter((gauge) => typeof entry.data[gauge] === 'number'
          && entry.data[gauge] > Math.max(0, queueBaseline.find((prior0) => prior0.id === entry.id)?.data?.[gauge] ?? 0)).map((gauge) => `${entry.id}:${gauge}=${entry.data[gauge]}`) : [`${entry.id}: snapshot missing`]));
        if (residue.length === 0) {
          drained = true;
          break;
        }
        await sleep(2_000);
      }
      const gcAfter = await gcState(ctx.http, ctx.target);

      const writes = ctx.history.filter((op) => op.kind === 'write');
      const completed = !stopReason && (writesDone >= plan.maxWrites || writingMs >= budgetMs);
      ctx.run.assert({
        assertionId: 'soak.completed', evidence: 'soak/summary.json', expected: `the soak ran its plan: ${plan.maxWrites} writes or ${plan.durationSeconds}s`,
        observed: `${writesDone} writes in ${Math.round(((prior?.elapsedMs ?? 0) + writingMs) / 1_000)}s${stopReason ? `; stopped early: ${stopReason}` : ''}${prior ? ` (resumed from ${base.inputs.resume})` : ''}`,
        note: stopReason && !stopReason.startsWith('abort') ? `resume with --resume ${ctx.run.dir}` : '', scenarioId: SID,
        status: completed ? STATUS.PASS : STATUS.UNKNOWN,
      });
      ctx.run.assert({
        assertionId: 'ops.committed', evidence: 'ledger.ndjson', expected: 'every write accepted and COMMITTED', observed: outcomeCounts(writes), scenarioId: SID,
        status: writes.length === 0 ? STATUS.UNKNOWN : (writes.some((op) => op.outcome === OUTCOME.UNKNOWN) ? STATUS.UNKNOWN : pass(writes.every((op) => op.accepted !== false && op.outcome === OUTCOME.COMMITTED))),
      });
      ctx.run.assert({
        assertionId: 'ops.reconciled-continuously', evidence: 'samples.ndjson', expected: `each committed write was on every member within ${ctx.convergenceMs / 1_000}s of its COMMITTED, as the soak ran`,
        observed: `${reconciled.visible}/${reconciled.committed}`, scenarioId: SID, status: reconciled.committed === 0 ? STATUS.UNKNOWN : pass(reconciled.visible === reconciled.committed),
      });
      const leaders = [...sampled.leaders];
      ctx.run.assert({
        assertionId: 'leader.no-rotation', evidence: 'samples.ndjson', expected: 'one LEADER, the same member, in every health sample',
        observed: `${leaders.join(' → ') || 'none'} over ${sampled.samples} samples; ${sampled.leaderless} leaderless`, scenarioId: SID,
        status: sampled.samples === 0 ? STATUS.UNKNOWN : pass(leaders.length === 1 && !leaders[0].includes('+') && sampled.leaderless === 0),
      });
      ctx.run.assert({
        assertionId: 'pids-stable', evidence: 'samples.ndjson', expected: 'one pid per validator throughout (no exit, no replacement)',
        observed: sampled.pids.map((set, id) => `${id}:${[...set].join('→') || '?'}`).join(' '), scenarioId: SID,
        status: sampled.pids.some((set) => set.size === 0) ? STATUS.UNKNOWN : pass(sampled.pids.every((set) => set.size === 1)),
      });
      ctx.run.assert({
        assertionId: 'queues.baseline', evidence: 'samples.ndjson', expected: `every queue gauge on every member back to its pre-soak value within ${drainMs / 1_000}s; every accepted operation terminal`,
        observed: `${drained ? 'drained' : `residue ${brief(residue)}`} after ${Date.now() - drainStarted}ms; ${open.length} operation(s) still open; peak gauges ${brief(sampled.queueMax)}`, scenarioId: SID,
        status: pass(drained && open.length === 0),
      });
      const gcRan = gcAfter.filter((entry, index) => JSON.stringify(entry) !== JSON.stringify(gcBefore[index])).map((entry) => entry.id);
      ctx.run.assert({
        assertionId: 'gc.none-during', evidence: 'samples.ndjson', expected: 'no segment or binary GC ran during the soak (GC status unchanged on every member)',
        observed: gcRan.length ? `GC state changed on ${gcRan.join(',')}` : 'unchanged', scenarioId: SID,
        status: gcAfter.some((entry) => entry.status !== 200) ? STATUS.UNKNOWN : pass(gcRan.length === 0),
      });

      // Logs: no fatal signature, no unexpected WARN/ERROR once the known mock Beacon noise is removed.
      const texts = await Promise.all(ctx.target.nodes.map((node, index) => logTextSince(ctx.target, node.id, logOffsets[index])));
      const fatal = texts.flatMap((text, id) => String(text ?? '').split('\n').filter((line) => /OutOfMemoryError|Too many open files|FATAL|MediaDriver.*(?:crash|terminat)/i.test(line)).slice(0, 3).map((line) => `${id}: ${line.trim().slice(0, 160)}`));
      ctx.run.assert({
        assertionId: 'logs.no-fatal', evidence: 'logs', expected: 'no OOM, "Too many open files", fatal or MediaDriver crash in any validator log during the soak',
        observed: texts.some((text) => text === null) ? 'a validator log is unreadable' : (fatal.length ? brief(fatal) : 'none'), scenarioId: SID,
        status: texts.some((text) => text === null) ? STATUS.FAIL : pass(fatal.length === 0),
      });
      const scans = texts.map((text) => (text === null ? null : scanWarnErrors(text, { allow })));
      await ctx.run.writeJson('logs/P8-signatures.json', scans);
      const unexpected = scans.flatMap((scan, id) => (scan?.unexpected ?? []).map((sig) => `${id}: ${sig.count}× ${sig.signature}`));
      ctx.run.assert({
        assertionId: 'logs.no-unexpected-warn-error', evidence: 'logs/P8-signatures.json', expected: 'no WARN/ERROR signature beyond the known mock Beacon noise',
        observed: scans.some((scan) => !scan) ? 'a validator log is unreadable' : (unexpected.length ? brief(unexpected) : 'none'), scenarioId: SID,
        status: scans.some((scan) => !scan) ? STATUS.FAIL : pass(unexpected.length === 0),
      });

      // Resource slopes after the warm-up.
      const after = (series) => series.filter((point) => point.t - started >= warmupMs);
      const rss = sampled.rss.map((series) => slopePerHour(after(series)));
      ctx.run.assert({
        assertionId: 'rss.slope', evidence: 'samples.ndjson', expected: `no validator's RSS grows faster than ${rssMax} MiB/hour after the first ${warmupMs / 60_000} minutes`,
        observed: rss.map((slope, id) => `${id}: ${slope === null ? '?' : `${(slope / MIB).toFixed(1)} MiB/h`}`).join(' '), scenarioId: SID,
        status: rss.some((slope) => slope === null) ? STATUS.UNKNOWN : pass(rss.every((slope) => slope / MIB <= rssMax)),
      });
      const fds = sampled.fds.map((series) => slopePerHour(after(series)));
      ctx.run.assert({
        assertionId: 'fd.slope', evidence: 'samples.ndjson', expected: `no validator's open file descriptors grow faster than ${fdMax}/hour after the warm-up`,
        observed: fds.map((slope, id) => `${id}: ${slope === null ? '?' : `${slope.toFixed(2)}/h`}`).join(' '), scenarioId: SID,
        status: fds.some((slope) => slope === null) ? STATUS.UNKNOWN : pass(fds.every((slope) => slope < fdMax)),
      });

      const bad = digests.filter((entry) => !entry.equal || entry.unknown.length);
      ctx.run.assert({
        assertionId: 'digests.periodic', evidence: 'timeline.ndjson', expected: `the strict digest of / identical on every member every ${digestMs / 60_000} minutes`,
        observed: digests.length ? `${digests.length - bad.length}/${digests.length} equal${bad.length ? `; ${brief(bad.map((entry) => `${entry.label}: ${entry.unknown.length ? `export failed on ${entry.unknown.join(',')}` : 'differs'}`))}` : ''}` : 'no periodic digest was due',
        scenarioId: SID, status: bad.some((entry) => entry.unknown.length && entry.equal !== false) ? STATUS.UNKNOWN : pass(bad.length === 0),
      });

      const settled = await gateSettled(ctx, SID, 'after-soak', { deadlineMs: ctx.recoveryMs });
      if (settled.settled) {
        const { observation } = await judge(ctx, SID);
        await finishWithDigest(ctx, SID, observation);
        const checks = [];
        for (const op of writes.filter((entry) => binaries.has(entry.id) && entry.outcome === OUTCOME.COMMITTED)) {
          const blobId = observation.members.map((member) => blobIdOf(member.nodes[op.path]?.[FILE_DATA])).find(Boolean) ?? null;
          const result = blobId ? await blobEverywhere(ctx.http, ctx.target.nodes, blobId, { bytes: binaries.get(op.id) }) : null;
          checks.push({ blobId, id: op.id, ok: Boolean(result?.readable && result.identical && result.matches) });
        }
        ctx.run.assert({
          assertionId: 'binaries.bytes', evidence: 'soak/summary.json', expected: 'each committed binary write: its bytes read back from every member equal the written bytes',
          observed: checks.length ? `${checks.filter((check) => check.ok).length}/${checks.length}${checks.some((check) => !check.ok) ? `; ${brief(checks.filter((check) => !check.ok).map((check) => `${check.id.slice(0, 12)} ${check.blobId ?? `no blob id in ${FILE_DATA}`}`))}` : ''}` : 'no binary write in this soak',
          scenarioId: SID, status: pass(checks.every((check) => check.ok)),
        });
      }
      await ctx.run.writeJson('soak/summary.json', {
        binaries: binaries.size, digests, drained, elapsedMs: (prior?.elapsedMs ?? 0) + writingMs, leaders, outcomes: outcomeCounts(writes), plan, reconciled,
        resumedFrom: base.inputs?.resume ?? null, stopReason, writesDone,
      });
      await saveState({ completed, stopReason });
    } finally {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      if (sampler) await sampler.stop();
      if (!existsSync(path.join(ctx.run.dir, 'soak', 'state.json'))) await saveState({ stopReason: stopReason ?? 'not started' });
    }
  }, { processDeath: true });
}

export const SCENARIOS = Object.freeze({ 'low-rate-soak': lowRateSoak });
