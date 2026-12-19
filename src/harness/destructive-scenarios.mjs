// Destructive scenarios (risk class D), charter §7 phases 5-7: D5-01..05 durability crash windows,
// R6-03 stale follower replay, R6-04 empty follower bootstrap, R6-05 snapshot validation, B7-01..03
// bounded backpressure. They run only on a disposable root with --allow-class D (target.mjs), every
// one under the abort guard (guard.mjs, charter §4.2), and judge outcomes with the offline history
// checker (history.mjs) and the strict state digest.
//
// Shape of every scenario: a settled cluster; a bounded, recorded history (one entry per proposal);
// one scoped fault or destructive step at a time; recovery; then the history check over the run's
// namespaces on every member, and the digest of / identical everywhere. A member left paused by an
// aborted step is resumed in cleanup, recorded as cleanup; cleanup never changes a verdict.

import { randomBytes } from 'node:crypto';

import { expectedRecord, RECORD } from '../record.mjs';
import { classifyOperation, fetchOperation, harnessSigner, OUTCOME, reconcile, registerWallet, resubmit, submitWrite } from './client.mjs';
import { STATUS } from './evidence.mjs';
import {
  context as faultContext, copiesOf, digestGate, gateSettled, injectStop, logSince, logSize, resolveByState, restartMember, restartMembers,
} from './fault-scenarios.mjs';
import { waitMemberDown, waitSettled } from './faults.mjs';
import { GuardAbort, startGuard } from './guard.mjs';
import { allCommittedStatus, historyContext, judge, outcomeCounts, registerAll, runOp, settle, submitOp } from './ordering-scenarios.mjs';
import { createStoreOps } from './store-ops.mjs';
import { processState } from './target.mjs';

const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lower = (value) => String(value ?? '').toLowerCase();

function brief(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function pool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

// Charter §4.1 budgets for these campaigns; a campaign asking for more refuses before its first request.
export const DESTRUCTIVE_BUDGET = Object.freeze({ attempts: 200, clients: 2, concurrencyPerClient: 8, ops: 50 });

function requireBudget(label, value, limit) {
  if (!(value > 0) || value > limit) throw new Error(`${label} is ${value}; its budget is 1-${limit} (charter §4.1)`);
}

// ---------------------------------------------------------------------------------------
// Context, guard and cleanup

function destructiveContext(base, params) {
  const ctx = { ...historyContext(base, params), ...faultContext(base, params) };
  ctx.storeOps = base.storeOps ?? createStoreOps(base.target, { env: base.env, run: base.run });
  ctx.paused = new Set();
  ctx.pausedAt = new Map();
  ctx.pauseLimitMs = pauseLimitMs(params);
  ctx.electionMs = Number(params.electionSeconds ?? 90) * 1_000;
  return ctx;
}

// Aeron's liveness bound: a member SIGSTOPped longer than the cluster's service interval (10 s) fail-stops
// when it is resumed ("ConductorServiceTimeoutException: FATAL - service interval exceeded", then
// AeronClusterFailureCoordinator shuts it down; real run, jar 0feb542bb8). Every pause in these campaigns is
// therefore budgeted: at most `pauseLimitSeconds` (default 6 s, refused above 9 s) from a member's SIGSTOP
// to its SIGCONT, kill and resume included (PAUSE_RESERVE_MS is kept back for them).
export const AERON_SERVICE_INTERVAL_MS = 10_000;
export const PAUSE_RESERVE_MS = 1_500;
export function pauseLimitMs(params = {}) {
  const seconds = Number(params.pauseLimitSeconds ?? 6);
  if (!(seconds > 0) || seconds * 1_000 > AERON_SERVICE_INTERVAL_MS * 0.9) {
    throw new Error(`pauseLimitSeconds is ${seconds}; a pause must stay under ${AERON_SERVICE_INTERVAL_MS * 0.9 / 1_000}s (Aeron's ${AERON_SERVICE_INTERVAL_MS / 1_000}s service interval fail-stops a longer-paused member)`);
  }
  return seconds * 1_000;
}

// Milliseconds a hold may still last before the earliest paused member reaches its budget (reserve kept back).
export function pauseBudgetLeft(ctx, now = Date.now()) {
  if (!ctx.pausedAt?.size) return Infinity;
  return ctx.pauseLimitMs - (now - Math.min(...ctx.pausedAt.values())) - PAUSE_RESERVE_MS;
}

const memberAlive = async (ctx, id) => {
  const proc = await (ctx.processState ?? processState)(ctx.target.nodes[id]);
  return { alive: Boolean(proc.pid) && (proc.command !== undefined || proc.listenerPids?.includes(proc.pid)), pid: proc.pid ?? null };
};

// Cleanup (never a verdict): start every member whose process is gone, as a supervisor would, so the
// suite's post-campaign settle finds all members; recorded as cleanup events.
export async function superviseDown(ctx, label) {
  for (const node of ctx.target.nodes) {
    const health = await ctx.http.request(`${node.url}/health`, { timeout: 2_000 });
    if (health.status !== 0) continue;
    const { alive, pid } = await memberAlive(ctx, node.id);
    if (alive) continue;
    const result = await ctx.faults.member('start', node.id).catch((error) => ({ error: error.message, exitCode: 1 }));
    await ctx.run.event('cleanup.start', { exitCode: result.exitCode, label, member: node.id, pidBefore: pid });
  }
}

// Guard thresholds from the campaign (`params.guard`), e.g. { "processDeath": true }.
function guardThresholds(params, extra) {
  return { ...(params.guard ?? {}), ...extra };
}

// Run `body` under the abort guard. A GuardAbort ends the body (no further mutation); paused members
// are resumed (cleanup); the guard's verdict and its resource observation are required assertions.
export async function guarded(base, params, scenarioId, body, extra = {}) {
  const ctx = destructiveContext(base, params);
  const guard = startGuard({ http: ctx.http, run: ctx.run, sampleResources: base.resources, target: ctx.target, thresholds: guardThresholds(params, extra) });
  ctx.guard = guard;
  ctx.checkpoint = () => guard.check();
  let failure = null;
  try {
    await body(ctx);
  } catch (error) {
    if (!(error instanceof GuardAbort)) failure = error;
  } finally {
    const resumed = await Promise.all([...ctx.paused].map(async (id) => ({ id, result: await ctx.faults.member('resume', id).catch((error) => ({ error: error.message, exitCode: 1 })) })));
    for (const { id, result } of resumed) {
      ctx.paused.delete(id);
      ctx.pausedAt.delete(id);
      await ctx.run.event('cleanup.resume', { exitCode: result.exitCode, member: id });
    }
    // r6-snapshot-validation with repair: false leaves its refused member down on purpose.
    if (params.superviseCleanup !== false && params.repair !== false) {
      if (resumed.length) await sleep(2_000);
      await superviseDown(ctx, scenarioId).catch((error) => ctx.run.event('cleanup.error', { message: error.message }));
    }
    const report = await guard.stop();
    await ctx.run.writeJson(`guard/${scenarioId}.json`, report);
    ctx.run.assert({
      assertionId: 'guard.no-abort', evidence: `guard/${scenarioId}.json`,
      expected: 'no charter §4.2 abort condition during the run (two leaders twice in a row, no leader > 90 s, disk < 10 GiB free, root growth > 5 GiB, RSS > 45% RAM or CPU > 600% for 2 min, swap +1 GiB in 5 min, unplanned validator exit)',
      observed: report.trip ? `ABORTED after ${Math.round(report.trip.afterMs / 1_000)}s: ${report.trip.reason} — ${report.trip.detail}`
        : `${report.leaderSamples} leader samples (max leaderless ${Math.round(report.maxLeaderlessMs / 1_000)}s), ${report.resourceSamples} resource samples`,
      scenarioId, status: pass(!report.trip),
    });
    ctx.run.assert({
      assertionId: 'guard.resources-observed', evidence: `guard/${scenarioId}.json`, expected: 'the guard obtained at least one disk/process resource sample (missing is UNKNOWN, never healthy)',
      observed: `${report.resourceSamples} samples; min free disk ${report.minDiskFreeBytes === null ? '?' : `${(report.minDiskFreeBytes / 1024 ** 3).toFixed(1)} GiB`}, max RSS ${report.maxRssBytes === null ? '?' : `${(report.maxRssBytes / 1024 ** 3).toFixed(2)} GiB`}, max CPU ${report.maxCpuPercent ?? '?'}%`,
      scenarioId, status: report.resourceSamples > 0 ? STATUS.PASS : STATUS.UNKNOWN,
    });
  }
  if (failure) throw failure;
}

export async function pauseMember(ctx, scenarioId, label, id, mark) {
  const result = await ctx.faults.member('pause', id);
  ctx.paused.add(id);
  ctx.pausedAt?.set(id, Date.now());
  const probe = await ctx.http.request(`${ctx.target.nodes[id].url}/health`, { timeout: 500 });
  mark?.('pause', { exitCode: result.exitCode, health: probe.status, member: id });
  const ok = result.exitCode === 0 && probe.status === 0;
  ctx.run.assert({
    assertionId: `${label}.pause-${id}`, evidence: 'timeline.ndjson', expected: `member ${id} paused (SIGSTOP through member.sh): /health unanswered`,
    observed: `exit ${result.exitCode}; /health ${probe.status}`, scenarioId, status: pass(ok),
  });
  return ok;
}

// SIGCONT every paused member at once (a sequential wait would keep the others stopped past Aeron's
// liveness bound), then each must answer /health again (any status: with its leader killed a follower
// answers 503 until the election) and keep its pid. A member whose process is gone fail-stopped: the
// row fails and it is restarted as a supervisor would (member.sh start), so the run can continue.
export async function resumeAll(ctx, scenarioId, label, mark, ids = [...ctx.paused]) {
  const before = new Map(await Promise.all(ids.map(async (id) => [id, (await memberAlive(ctx, id)).pid])));
  const results = await Promise.all(ids.map(async (id) => {
    const pausedMs = ctx.pausedAt?.has(id) ? Date.now() - ctx.pausedAt.get(id) : null;
    const result = await ctx.faults.member('resume', id);
    ctx.paused.delete(id);
    ctx.pausedAt?.delete(id);
    return { id, pausedMs, result };
  }));
  const failStopped = [];
  for (const { id, pausedMs, result } of results) {
    const node = ctx.target.nodes[id];
    const started = Date.now();
    let status = 0;
    let state = await memberAlive(ctx, id);
    while (Date.now() - started <= 30_000 && state.alive && state.pid === before.get(id)) {
      status = (await ctx.http.request(`${node.url}/health`, { timeout: 2_000 })).status;
      if (status !== 0) break;
      await sleep(500);
      state = await memberAlive(ctx, id);
    }
    const survived = state.alive && state.pid === before.get(id) && status !== 0;
    mark?.('resume', { exitCode: result.exitCode, health: status, member: id, pausedMs, survived });
    ctx.run.assert({
      assertionId: `${label}.resume-${id}`, evidence: 'timeline.ndjson', expected: `member ${id} resumed (SIGCONT) after at most ${ctx.pauseLimitMs / 1_000}s stopped, keeps its pid and answers /health within 30s`,
      observed: `exit ${result.exitCode}; stopped ${pausedMs ?? '?'}ms; ${survived ? `/health ${status} after ${Date.now() - started}ms` : `fail-stopped (pid ${before.get(id)} → ${state.pid ?? 'none'}): restarted by the harness`}`,
      scenarioId, status: pass(result.exitCode === 0 && survived),
    });
    if (!survived && !state.alive) failStopped.push(id);
  }
  for (const id of failStopped) {
    await ctx.run.event('member.fail-stopped', { label, member: id });
    await restartMember(ctx, scenarioId, id);
  }
  return { failStopped };
}

export async function resumeMember(ctx, scenarioId, label, id, mark) {
  return resumeAll(ctx, scenarioId, label, mark, [id]);
}

const leaderAndFollowers = (ctx, leader) => {
  const all = ctx.target.nodes.map((node) => node.id);
  return { all, followers: all.filter((id) => id !== leader.id) };
};

function expectedValues({ id, message, organization, signer }) {
  return expectedRecord({ message, organization, proposalId: id, wallet: signer.address });
}

// The final outcome of a proposal after faults: a member that applied it answers COMMITTED from
// replicated state (with its path); otherwise the retry's own verdict; otherwise UNKNOWN.
async function finalizeOp(ctx, op, { row, retry, retryVerdict }) {
  const answers = await Promise.all(ctx.target.nodes.map(async (node) => {
    const response = await ctx.http.request(`${node.url}/v1/ops/operations/${encodeURIComponent(op.id)}`);
    return { id: node.id, json: response.json, status: response.status };
  }));
  const committed = answers.find((answer) => answer.status === 200 && answer.json?.state === 'COMMITTED');
  op.returnedAt = ctx.clock();
  if (committed) {
    op.outcome = OUTCOME.COMMITTED;
    op.path = committed.json.path ?? (retryVerdict?.outcome === OUTCOME.COMMITTED ? retry?.storagePath : null) ?? row.storagePath;
  } else if (retryVerdict && retryVerdict.outcome !== OUTCOME.UNKNOWN) {
    op.outcome = retryVerdict.outcome;
    op.reason = retryVerdict.reason;
  } else {
    op.outcome = OUTCOME.UNKNOWN;
    op.reason = 'no member reports it applied, and no retry verdict';
  }
  return answers.map((answer) => ({ id: answer.id, state: answer.json?.state ?? null, status: answer.status }));
}

// ---------------------------------------------------------------------------------------
// D5 durability crash windows. The crash is always a SIGKILL of the leader (the member that holds
// the operation's status and drives the commit); the window is held by pausing followers:
//   post-202            D5-01  no pause; SIGKILL the moment the 202 is observed. Either outcome is legal.
//   processing          D5-02  both followers paused BEFORE the submit: the command can reach the
//                              leader's log but cannot commit while they are paused. Held while the leader
//                              reports PROCESSING and its head lacks the node; then SIGKILL. A paused
//                              follower's kernel still queues the leader's packets, so after resume the
//                              followers may hold the entry and the new leader may commit it: either outcome
//                              is legal, never a partial one. Committing while both are paused fails
//                              window-reached (a commit without quorum).
//   durability-pending  D5-03  one follower paused before the submit; the moment the node is on the
//                              leader's head (applied, so committed in the Aeron log by the leader and the
//                              other follower) with durability not ACKED, that follower is paused too.
//                              Held while durability stays PENDING; then SIGKILL. It must survive.
//                              Launch with a long FileStore flush (OAK_FILESTORE_FLUSH_INTERVAL_MS) so a
//                              member's durability vote comes well after it applies.
//   post-commit         D5-04  SIGKILL after COMMITTED (durability ACKED); then every member is
//                              stopped and restarted from its store (no --fresh). It must survive both.
// After each: followers resumed, a new leader, the proposal resolved on the survivors, resent with the
// same proposalId (D5-05), the old leader restarted, then exactly one effect on every member.

export const WINDOWS = Object.freeze({
  'post-202': { expect: 'either', pause: 'none', scenarioId: 'D5-01' },
  processing: { expect: 'either', pause: 'both', scenarioId: 'D5-02' },
  'durability-pending': { expect: 'applied', pause: 'one', scenarioId: 'D5-03' },
  'post-commit': { expect: 'applied', pause: 'none', scenarioId: 'D5-04' },
});

async function leaderView(ctx, leaderUrl, op) {
  const [status, head] = await Promise.all([
    ctx.http.request(`${leaderUrl}/v1/ops/operations/${encodeURIComponent(op.id)}`, { timeout: 1_000 }),
    ctx.http.request(`${leaderUrl}/api/explore?path=${encodeURIComponent(op.path)}`, { timeout: 1_000 }),
  ]);
  const s = status.json ?? {};
  return {
    at: Math.round(ctx.clock()), durabilityState: s.durabilityState ?? null, head: head.status, http: status.status,
    onHead: head.status === 200 && lower(head.json?.properties?.[RECORD.proposalId]) === op.id, sourceState: s.sourceState ?? null, state: s.state ?? null,
  };
}

const committedView = (view) => view.state === 'COMMITTED' || view.durabilityState === 'ACKED';

// Hold the window; returns { reached, how, sawCommitted, appliedOnLeader, views }.
async function holdWindow(ctx, name, { followers, leaderUrl, mark, op, params, scenarioId }) {
  const pollMs = Number(params.windowPollMs ?? 5);
  const holdMs = Number(params.holdMs ?? 1_500);
  const deadlineMs = Number(params.windowSeconds ?? 20) * 1_000;
  const views = [];
  const started = Date.now();
  const look = async () => {
    const view = await leaderView(ctx, leaderUrl, op);
    views.push(view);
    return view;
  };
  if (name === 'post-202') return { appliedOnLeader: null, how: 'SIGKILL issued as soon as the 202 was observed', reached: true, sawCommitted: false, views };
  if (name === 'post-commit') {
    const verdict = await reconcile(ctx.http, ctx.target, ctx.run, op.id, { deadlineMs: ctx.terminalMs, intervalMs: ctx.pollMs });
    const view = await look();
    const reached = verdict.outcome === OUTCOME.COMMITTED && view.durabilityState !== 'PENDING';
    if (verdict.outcome === OUTCOME.COMMITTED) mark('committed', { durabilityState: view.durabilityState });
    return { appliedOnLeader: view.onHead, how: `leader reported ${verdict.outcome} (durability ${view.durabilityState ?? '?'})`, reached, sawCommitted: verdict.outcome === OUTCOME.COMMITTED, views };
  }
  if (name === 'processing') {
    let since = null;
    while (Date.now() - started <= deadlineMs && pauseBudgetLeft(ctx) > 0) {
      const view = await look();
      if (committedView(view) || view.onHead) {
        mark('window.violated', view);
        return {
          appliedOnLeader: view.onHead, how: `QUORUM VIOLATION: with both followers paused the leader reported ${view.state}/${view.durabilityState}, head ${view.head}`,
          reached: false, sawCommitted: committedView(view), violated: true, views,
        };
      }
      if (view.state === 'PROCESSING' || view.state === 'QUEUED') {
        since ??= Date.now();
        if (Date.now() - since >= holdMs) {
          mark('window.held', view);
          return { appliedOnLeader: false, how: `${view.state} (source ${view.sourceState}, durability ${view.durabilityState}) and absent from the leader head for ${holdMs}ms with both followers paused`, reached: true, sawCommitted: false, views };
        }
      } else {
        since = null;
      }
      await sleep(pollMs);
    }
    return { appliedOnLeader: false, how: `no stable PROCESSING view within ${Math.round((Date.now() - started) / 100) / 10}s (pause budget ${ctx.pauseLimitMs / 1_000}s)`, reached: false, sawCommitted: false, views };
  }
  // durability-pending (one follower already paused: bounded by its pause budget)
  while (Date.now() - started <= deadlineMs && pauseBudgetLeft(ctx) > 0) {
    const view = await look();
    if (committedView(view)) {
      mark('window.missed', view);
      return { appliedOnLeader: view.onHead, how: 'durability ACKED before the second follower could be paused', reached: false, sawCommitted: true, views };
    }
    if (view.onHead) {
      mark('applied-on-leader', view);
      await pauseMember(ctx, scenarioId, name, followers[0], mark);
      const hold = Math.min(holdMs, pauseBudgetLeft(ctx));
      if (hold < Math.min(holdMs, 300)) {
        mark('window.budget', { hold });
        return { appliedOnLeader: true, how: `applied on the leader head, but only ${Math.max(0, hold)}ms of the ${ctx.pauseLimitMs / 1_000}s pause budget left to hold`, reached: false, sawCommitted: false, views };
      }
      const holdStarted = Date.now();
      let last = view;
      while (Date.now() - holdStarted < hold) {
        last = await look();
        if (committedView(last)) {
          mark('window.missed', last);
          return { appliedOnLeader: true, how: `durability reached ACKED ${Date.now() - holdStarted}ms into the hold (the vote was already on its way)`, reached: false, sawCommitted: true, views };
        }
        await sleep(Math.max(pollMs, 20));
      }
      mark('window.held', last);
      return { appliedOnLeader: true, how: `applied on the leader head, durability ${last.durabilityState} (state ${last.state}) for ${hold}ms with both followers paused`, reached: true, sawCommitted: false, views };
    }
    await sleep(pollMs);
  }
  return { appliedOnLeader: false, how: `the node did not reach the leader head within ${Math.round((Date.now() - started) / 100) / 10}s (pause budget ${ctx.pauseLimitMs / 1_000}s)`, reached: false, sawCommitted: false, views };
}

// D5-02 on a validator whose admission checks quorum first: with both followers paused the leader refuses
// the write (503 service_unavailable, "Cluster unhealthy: no_quorum"; real run, jar 0feb542bb8), so the
// processing window cannot be opened by pausing followers. The refusal is then the contract: governed (503
// with a code), no operation created on any member, no effect (the history check), digest unchanged.
// No other deterministic way to crash the leader between admission and log commit exists over HTTP and
// signals: once admitted, the command is appended and replicated within the packing window while the
// followers are running, so pausing them after the 202 is a race (D5-01 already covers "either outcome").
async function refusedWithoutQuorum(ctx, { all, digestBefore, mark, name, op, row, sid, timeline }) {
  mark('refused', { code: row.errorCode, http: row.httpStatus });
  if (ctx.paused.size) await resumeAll(ctx, sid, name, mark);
  ctx.run.assert({
    assertionId: `${name}.refused-without-quorum`, evidence: 'ledger.ndjson', expected: 'with both followers paused the leader refuses admission with a governed 503 naming a code (no quorum)',
    observed: `http ${row.httpStatus}${row.errorCode ? ` ${row.errorCode}` : ''}: ${brief(row.body, 200)}`, scenarioId: sid,
    status: pass(row.httpStatus === 503 && Boolean(row.errorCode)),
  });
  ctx.run.assert({
    assertionId: `${name}.refusal-names-quorum`, evidence: 'ledger.ndjson', expected: 'the refusal names the missing quorum (no_quorum)', kind: 'diagnostic',
    observed: brief(row.body, 200), scenarioId: sid, status: pass(/no_quorum|quorum/i.test(String(row.body))),
  });
  ctx.run.assert({
    assertionId: `${name}.window-reached`, evidence: `windows/${sid}-${name}.json`, expected: 'the leader admits the write with both followers paused, opening the PROCESSING window', kind: 'diagnostic',
    note: 'admission checks quorum before the queue: the processing window cannot be opened by pausing followers', observed: 'refused at admission', scenarioId: sid, status: STATUS.UNKNOWN,
  });
  const settled = await gateSettled(ctx, sid, `${name}.after-refusal`, { deadlineMs: ctx.recoveryMs });
  await sleep(1_000);
  const known = [];
  for (const node of ctx.target.nodes) {
    const response = await ctx.http.request(`${node.url}/v1/proposals/${encodeURIComponent(op.id)}/status`);
    if (response.status !== 404) known.push(`${node.id}: status http ${response.status}`);
  }
  if (settled.settled) {
    const status = await ctx.http.request(`${settled.leader.url}/v1/ops/operations/${encodeURIComponent(op.id)}`);
    if (status.status !== 404) known.push(`leader ops http ${status.status}`);
  }
  ctx.run.assert({
    assertionId: `${name}.no-operation`, evidence: 'ledger.ndjson', expected: 'the refused proposal is known to no member (/v1/proposals/{id}/status and the leader\'s /v1/ops/operations/{id} answer 404)',
    observed: known.length ? known.join('; ') : `unknown on members ${all.join(',')}`, scenarioId: sid, status: settled.settled ? pass(known.length === 0) : STATUS.UNKNOWN,
  });
  const after = settled.settled ? await digestGate(ctx, sid, `${name}.after`) : null;
  const digestOf = (comparison) => (comparison && !comparison.unknown.length && comparison.equal ? Object.values(comparison.digests)[0] : null);
  ctx.run.assert({
    assertionId: `${name}.digest-unchanged`, evidence: 'exports/', expected: 'the strict digest after the refusal equals the one before the followers were paused',
    observed: digestOf(digestBefore) && digestOf(after) ? (digestOf(digestBefore) === digestOf(after) ? `identical ${digestOf(after).slice(0, 16)}…` : 'differs') : 'a digest is missing', scenarioId: sid,
    status: digestOf(digestBefore) && digestOf(after) ? pass(digestOf(digestBefore) === digestOf(after)) : STATUS.UNKNOWN,
  });
  const record = { expect: 'refused', name, outcome: op.outcome, proposalId: op.id, refusal: { body: row.body, code: row.errorCode, http: row.httpStatus }, scenarioId: sid, state: 'REFUSED', timeline };
  await ctx.run.writeJson(`windows/${sid}-${name}.json`, record);
  return record;
}

async function crashWindow(ctx, name, { organization, params, signer }) {
  const spec = WINDOWS[name];
  const sid = spec.scenarioId;
  const timeline = [];
  const mark = (event, detail = {}) => timeline.push({ at: Math.round(ctx.clock()), event, ...detail });
  const pre = await gateSettled(ctx, sid, `${name}.before`, { deadlineMs: ctx.recoveryMs });
  if (!pre.settled) return { name, skipped: 'cluster not settled' };
  await registerWallet(ctx.http, ctx.target, ctx.run, signer);
  const { all, followers } = leaderAndFollowers(ctx, pre.leader);
  const leader = pre.leader.id;
  const attempts = Number(params.windowAttempts ?? 2);
  let held = null;
  let op = null;
  let row = null;
  // D5-02: the strict digest before the followers are paused, to prove a refused admission changed nothing.
  const digestBefore = name === 'processing' ? await digestGate(ctx, sid, `${name}.before`) : null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    ctx.checkpoint();
    const pauseFirst = spec.pause === 'both' ? followers : (spec.pause === 'one' ? [followers[1]] : []);
    for (const id of pauseFirst) await pauseMember(ctx, sid, name, id, mark);
    const message = `oak harness ${sid} ${name} ${attempt} ${ctx.run.id}`;
    const invokedAt = ctx.clock();
    row = await submitWrite(ctx.http, ctx.target, ctx.run, { leaderUrl: pre.leader.url, message, organization, signer });
    const answeredAt = ctx.clock();
    const accepted = (row.httpStatus === 200 || row.httpStatus === 202) && Boolean(row.operationId);
    op = {
      accepted: accepted || row.httpStatus === 0, answeredAt, appliedAt: null, client: 'a', httpStatus: row.httpStatus, id: lower(row.operationId ?? row.proposalId), invokedAt, kind: 'write',
      label: `${name}-${attempt}`, outcome: accepted ? null : (row.httpStatus === 0 ? OUTCOME.UNKNOWN : OUTCOME.REJECTED), path: accepted ? row.storagePath : null,
      returnedAt: accepted ? null : answeredAt, values: null, wallet: signer.address.toLowerCase(),
    };
    op.values = expectedValues({ id: op.id, message, organization, signer });
    ctx.history.push(op);
    mark('answered', { attempt, http: row.httpStatus, proposalId: op.id });
    if (!accepted && name === 'processing' && row.httpStatus !== 0) {
      return refusedWithoutQuorum(ctx, { all, digestBefore, mark, name, op, row, sid, timeline });
    }
    if (!accepted) {
      ctx.run.assert({
        assertionId: `${name}.accepted`, evidence: 'ledger.ndjson', expected: 'the write is accepted (202) by the leader', observed: `http ${row.httpStatus} ${brief(row.body, 160)}`,
        scenarioId: sid, status: row.httpStatus === 0 ? STATUS.UNKNOWN : STATUS.FAIL,
      });
      if (ctx.paused.size) await resumeAll(ctx, sid, name, mark);
      return { name, skipped: 'not accepted', timeline };
    }
    held = await holdWindow(ctx, name, { followers, leaderUrl: pre.leader.url, mark, op, params, scenarioId: sid });
    mark('window', { attempt, how: held.how, reached: held.reached });
    if (held.reached || held.violated || attempt === attempts) break;
    // Missed (durability ACKED first, or the pause budget ran out): let this proposal finish normally and
    // try again with a new one.
    if (ctx.paused.size) await resumeAll(ctx, sid, name, mark);
    await settle(ctx, op);
    await gateSettled(ctx, sid, `${name}.retry-${attempt}`, { deadlineMs: ctx.recoveryMs });
  }

  ctx.run.assert({
    assertionId: `${name}.window-reached`, evidence: `windows/${sid}-${name}.json`,
    expected: `the crash hits the ${name} window (${spec.pause === 'none' ? 'no pause' : `followers paused: ${spec.pause}`})`,
    observed: `${held.how}; ${timeline.filter((entry) => entry.event === 'window').length} attempt(s)`, scenarioId: sid,
    status: held.reached ? STATUS.PASS : (held.violated ? STATUS.FAIL : STATUS.UNKNOWN),
  });

  // The crash: SIGKILL the leader (member.sh returns once the process is gone), release every paused
  // follower at once, then confirm the leader is down.
  mark('kill.begin');
  const kill = await ctx.faults.member('kill', leader);
  if (ctx.paused.size) await resumeAll(ctx, sid, name, mark);
  const down = await waitMemberDown(ctx.http, ctx.target.nodes[leader], { deadlineMs: 60_000 });
  const killed = kill.exitCode === 0 && down.down;
  mark('kill.end', { down: down.down });
  ctx.run.assert({
    assertionId: `member-${leader}.kill`, evidence: 'timeline.ndjson', expected: `member ${leader} SIGKILLed: pid gone, port closed`,
    observed: `exit ${kill.exitCode}; down=${down.down} after ${down.elapsedMs}ms (${brief(down.last, 120)})`, scenarioId: sid, status: pass(killed),
  });
  const gap = timeline.find((entry) => entry.event === 'kill.begin').at - Math.round(op.answeredAt);
  ctx.run.assert({
    assertionId: `${name}.timing`, evidence: `windows/${sid}-${name}.json`, expected: 'timing of the crash recorded (ms after the 202)', kind: 'diagnostic',
    observed: `SIGKILL began ${gap}ms after the 202; ${held.views.length} leader views; last ${brief(held.views.at(-1) ?? null, 160)}`, scenarioId: sid, status: STATUS.PASS,
  });
  if (!killed) return { name, timeline };

  const election = await gateSettled(ctx, sid, `${name}.new-leader`, { deadlineMs: ctx.electionMs, members: followers });
  let state = 'UNKNOWN';
  if (election.settled) {
    const resolveMs = Number(params.resolveSeconds ?? 20) * 1_000;
    [{ state }] = await resolveByState(ctx, [row], followers, resolveMs);
  }
  // Without the window's precondition (applied on the leader; COMMITTED observed) either outcome is legal.
  let expect = spec.expect;
  if (name === 'durability-pending' && !held.appliedOnLeader) expect = 'either';
  if (name === 'post-commit' && !held.sawCommitted) expect = 'either';
  const allowed = expect === 'either' ? ['APPLIED', 'ABSENT'] : [expect === 'absent' ? 'ABSENT' : 'APPLIED'];
  const meaning = {
    absent: 'the command never committed (both followers paused before it was sent), so it leaves no effect: anything else is a commit without quorum',
    applied: 'the command was applied (committed in the Aeron log by a majority) before the crash, so it survives the leader',
    either: 'APPLIED on every survivor or ABSENT on all of them, never DIVERGENT',
  }[expect];
  ctx.run.assert({
    assertionId: `${name}.resolved`, evidence: `windows/${sid}-${name}.json`, expected: meaning,
    observed: `${state} on members ${followers.join(',')}`, scenarioId: sid,
    status: ['UNREADABLE', 'UNKNOWN'].includes(state) ? STATUS.UNKNOWN : pass(allowed.includes(state)),
  });
  ctx.run.assert({
    assertionId: `${name}.no-premature-commit`, evidence: `windows/${sid}-${name}.json`,
    expected: 'a proposal the leader reported COMMITTED before the crash is present on the survivors after it',
    observed: held.sawCommitted ? `reported COMMITTED; ${state}` : 'not reported COMMITTED before the crash', scenarioId: sid,
    status: !held.sawCommitted ? STATUS.PASS : (['UNREADABLE', 'UNKNOWN'].includes(state) ? STATUS.UNKNOWN : pass(state === 'APPLIED')),
  });

  // D5-05: resend the same proposal to the new leader.
  let retry = null;
  let retryVerdict = null;
  if (election.settled) {
    retry = await resubmit(ctx.http, ctx.target, ctx.run, row, { leaderUrl: election.leader.url });
    retryVerdict = retry.operationId ? await reconcile(ctx.http, ctx.target, ctx.run, retry.operationId, { deadlineMs: ctx.terminalMs, intervalMs: ctx.pollMs }) : null;
    mark('retry', { http: retry.httpStatus, outcome: retryVerdict?.outcome ?? null });
    ctx.run.assert({
      assertionId: `${name}.retry`, evidence: 'ledger.ndjson',
      expected: state === 'ABSENT' ? 'the lost proposal, resent with the same proposalId, COMMITS' : 'the applied proposal, resent with the same proposalId, is refused as a duplicate (409) or accepted without a second effect',
      kind: state === 'ABSENT' ? 'required' : 'diagnostic',
      observed: `http ${retry.httpStatus}${retry.errorCode ? ` ${retry.errorCode}` : ''}${retryVerdict ? ` → ${retryVerdict.outcome}` : ''}`, scenarioId: 'D5-05',
      status: state === 'ABSENT' ? (retryVerdict?.outcome === OUTCOME.UNKNOWN ? STATUS.UNKNOWN : pass(retryVerdict?.outcome === OUTCOME.COMMITTED)) : pass(retry.httpStatus === 409),
    });
  }

  await restartMember(ctx, sid, leader);
  const post = await gateSettled(ctx, sid, `${name}.after-recovery`, { deadlineMs: ctx.recoveryMs });
  let copies = [];
  if (post.settled) {
    await sleep(1_000);
    // A legacy resend lands under the same parent (its name embeds the new leader's clock and the same id
    // prefix), so counting the parent's children that end with the prefix covers both paths.
    copies = await copiesOf(ctx, row, all);
  }
  ctx.run.assert({
    assertionId: `${name}.one-effect`, evidence: 'ledger.ndjson', expected: 'after the crash, the resend and the old leader\'s restart, exactly one node carries the proposal on every member',
    observed: post.settled ? `copies per member ${copies.map((count) => count ?? '?').join(',')}` : 'cluster not settled', scenarioId: 'D5-05',
    status: !post.settled || copies.includes(null) ? STATUS.UNKNOWN : pass(copies.every((count) => count === 1)),
  });

  if (name === 'post-commit' && post.settled) {
    // D5-04: the committed mutation also survives every member stopping (hard) and restarting from its store.
    const mode = params.restartMode === 'term' ? 'stop' : 'kill';
    mark('restart-all.begin', { mode });
    if (mode === 'kill') await Promise.all(all.map((id) => ctx.faults.member('kill', id)));
    else for (const id of [...all].reverse()) await ctx.faults.member('stop', id);
    const downs = await Promise.all(all.map((id) => waitMemberDown(ctx.http, ctx.target.nodes[id], { deadlineMs: 60_000 })));
    ctx.run.assert({
      assertionId: 'restart-all.down', evidence: 'timeline.ndjson', expected: `all members ${mode === 'kill' ? 'SIGKILLed' : 'stopped'} (no --fresh)`,
      observed: downs.map((down, id) => `${id}:${down.down}`).join(' '), scenarioId: sid, status: pass(downs.every((down) => down.down)),
    });
    await restartMembers(ctx, `${sid}/restart-all`, all);
    const again = await gateSettled(ctx, sid, 'restart-all.settled', { deadlineMs: ctx.recoveryMs });
    const [{ state: survived }] = again.settled ? await resolveByState(ctx, [row], all, ctx.convergenceMs) : [{ state: 'UNKNOWN' }];
    const after = again.settled ? await copiesOf(ctx, { ...row, originalStoragePath: row.storagePath }, all) : [];
    ctx.run.assert({
      assertionId: 'restart-all.survives', evidence: 'ledger.ndjson', expected: 'the COMMITTED write is present once on every member after all three restart from their stores',
      observed: `${survived}; copies ${after.map((count) => count ?? '?').join(',')}`, scenarioId: sid,
      status: !again.settled || after.includes(null) ? STATUS.UNKNOWN : pass(survived === 'APPLIED' && after.every((count) => count === 1)),
    });
  }

  const finalAnswers = post.settled ? await finalizeOp(ctx, op, { retry, retryVerdict, row }) : [];
  if (!post.settled) {
    op.outcome = OUTCOME.UNKNOWN;
    op.returnedAt = ctx.clock();
  }
  const record = {
    expect, finalAnswers, followers, held: { ...held, views: held.views.slice(-200) }, leader, name, outcome: op.outcome, path: op.path,
    proposalId: op.id, retry: retry ? { errorCode: retry.errorCode, http: retry.httpStatus, outcome: retryVerdict?.outcome ?? null, storagePath: retry.storagePath } : null,
    scenarioId: sid, state, timeline,
  };
  await ctx.run.writeJson(`windows/${sid}-${name}.json`, record);
  return record;
}

export async function crashWindows(base, params) {
  const windows = params.windows ?? Object.keys(WINDOWS);
  for (const name of windows) if (!WINDOWS[name]) throw new Error(`Unknown crash window ${name}; known: ${Object.keys(WINDOWS).join(', ')}`);
  requireBudget('D5 operations (windows × windowAttempts)', windows.length * Number(params.windowAttempts ?? 2), 12);
  await guarded(base, params, 'D5', async (ctx) => {
    const signer = harnessSigner(`${ctx.seed}/D5`);
    const organization = `D5${randomBytes(3).toString('hex')}`;
    await ctx.run.event('scenario.start', { scenarioId: 'D5', windows });
    if (!(await registerAll(ctx, 'D5-01', [signer]))) return;
    const records = [];
    for (const name of windows) {
      ctx.checkpoint();
      records.push(await crashWindow(ctx, name, { organization, params, signer }));
    }
    await ctx.run.writeJson('windows/D5-summary.json', records.map(({ expect, name, outcome, proposalId, scenarioId, state }) => ({ expect, name, outcome, proposalId, scenarioId, state })));
    ctx.checkpoint();
    const final = await gateSettled(ctx, 'D5-05', 'final', { deadlineMs: ctx.recoveryMs });
    if (!final.settled) return;
    await judge(ctx, 'D5-05');
    await digestGate(ctx, 'D5-05', 'final');
  });
}

// ---------------------------------------------------------------------------------------
// Shared history steps for R6 and B7

async function writeAndDelete(ctx, scenarioId, { deletes, label, organization, signer, writes }) {
  const ops = [];
  for (let index = 0; index < writes; index += 1) {
    ctx.checkpoint();
    ops.push(await runOp(ctx, { client: 'a', kind: 'write', label: `${label}-w${index}`, message: `oak harness ${scenarioId} ${label} ${index} ${ctx.run.id}`, organization, signer }));
  }
  const targets = ops.filter((op) => op.outcome === OUTCOME.COMMITTED).slice(0, deletes);
  for (const [index, written] of targets.entries()) {
    ctx.checkpoint();
    ops.push(await runOp(ctx, { client: 'a', contentPath: written.path, kind: 'delete', label: `${label}-d${index}`, signer }));
  }
  ctx.run.assert({
    assertionId: `${label}.committed`, evidence: 'ledger.ndjson', expected: `${writes} writes and ${Math.min(deletes, writes)} deletes COMMITTED`,
    observed: outcomeCounts(ops), scenarioId, status: ops.length < writes + Math.min(deletes, writes) ? STATUS.FAIL : allCommittedStatus(ops),
  });
  return ops;
}

// Which way a restarted member came back, from its log since `offset` (AeronConsensusEngine.onStart).
export function bootstrapPath(log) {
  const text = String(log ?? '');
  if (/Oak store is behind the Aeron snapshot|Snapshot load failed|Aeron log does not match this Oak store/.test(text)) return 'refused';
  if (/Snapshot:\s*present|Snapshot loaded|Snapshot read/.test(text)) return 'snapshot';
  if (/Snapshot:\s*none|Starting fresh \(no snapshot\)/.test(text)) return 'log-replay';
  return 'unknown';
}

// The line explaining why a member refused to start, from its log since the start.
export function refusalLine(log) {
  const lines = String(log ?? '').split('\n');
  const specific = lines.find((line) => /Snapshot load failed|Oak store is behind the Aeron snapshot|Aeron log does not match|snapshot|corrupt|checksum/i.test(line) && /ERROR|Exception|refus|fail/i.test(line));
  const general = lines.find((line) => /Caused by|\bERROR\b|Exception/.test(line));
  const line = specific ?? general;
  return line ? line.trim().slice(0, 300) : null;
}

// ---------------------------------------------------------------------------------------
// R6-03 stale follower replay.

export async function staleFollowerReplay(base, params) {
  const sid = 'R6-03';
  const writes = Number(params.writes ?? 12);
  const deletes = Number(params.deletes ?? 3);
  requireBudget(`${sid} operations`, 2 + writes + deletes, DESTRUCTIVE_BUDGET.ops);
  await guarded(base, params, sid, async (ctx) => {
    const pre = await gateSettled(ctx, sid, 'before');
    if (!pre.settled) return;
    const { all, followers } = leaderAndFollowers(ctx, pre.leader);
    const victim = followers.at(-1);
    const survivors = all.filter((id) => id !== victim);
    const signer = harnessSigner(`${ctx.seed}/${sid}`);
    const organization = `R63${randomBytes(3).toString('hex')}`;
    await ctx.run.event('scenario.start', { deletes, leader: pre.leader.id, scenarioId: sid, victim, writes });
    if (!(await registerAll(ctx, sid, [signer]))) return;
    await writeAndDelete(ctx, sid, { deletes: 0, label: 'before-stop', organization, signer, writes: 2 });
    if (!(await injectStop(ctx, sid, victim, params.mode === 'kill' ? 'kill' : 'term'))) return;
    const majority = await gateSettled(ctx, sid, 'majority', { deadlineMs: 30_000, members: survivors });
    if (!majority.settled) return;
    await writeAndDelete(ctx, sid, { deletes, label: 'behind', organization, signer, writes });
    ctx.checkpoint();
    const offset = await logSize(ctx, victim);
    const started = Date.now();
    await restartMember(ctx, sid, victim);
    const post = await gateSettled(ctx, sid, 'after-restart', { deadlineMs: ctx.recoveryMs });
    if (!post.settled) return;
    const { result } = await judge(ctx, sid);
    const catchUpMs = Date.now() - started;
    const deadlineMs = Number(params.catchUpSeconds ?? 180) * 1_000;
    ctx.run.assert({
      assertionId: 'catch-up', evidence: `history/${sid}.md`, expected: `member ${victim} replays everything it missed (${writes} writes, ${deletes} deletes) and holds exactly the others' nodes within ${deadlineMs / 1_000}s of its restart`,
      observed: `history check ${result.verdict} after ${catchUpMs}ms`, scenarioId: sid,
      status: result.verdict === 'UNKNOWN' ? STATUS.UNKNOWN : pass(result.verdict === 'PASS' && catchUpMs <= deadlineMs),
    });
    const path = bootstrapPath(await logSince(ctx, victim, offset));
    ctx.run.assert({
      assertionId: 'restart-path', evidence: 'timeline.ndjson', expected: 'how the stale member restarted (its log: snapshot or log replay)', kind: 'diagnostic',
      observed: path, scenarioId: sid, status: path === 'unknown' ? STATUS.UNKNOWN : STATUS.PASS,
    });
    await digestGate(ctx, sid, 'after-catch-up');
  });
}

// ---------------------------------------------------------------------------------------
// R6-04 empty follower bootstrap: a stopped follower's store is erased (disposable root only).

export async function emptyFollowerBootstrap(base, params) {
  const sid = 'R6-04';
  const writes = Number(params.writes ?? 8);
  const deletes = Number(params.deletes ?? 2);
  const after = Number(params.writesWhileEmpty ?? 2);
  requireBudget(`${sid} operations`, writes + deletes + after, DESTRUCTIVE_BUDGET.ops);
  await guarded(base, params, sid, async (ctx) => {
    const pre = await gateSettled(ctx, sid, 'before');
    if (!pre.settled) return;
    const { all, followers } = leaderAndFollowers(ctx, pre.leader);
    const victim = followers.at(-1);
    const survivors = all.filter((id) => id !== victim);
    const signer = harnessSigner(`${ctx.seed}/${sid}`);
    const organization = `R64${randomBytes(3).toString('hex')}`;
    await ctx.run.event('scenario.start', { leader: pre.leader.id, scenarioId: sid, victim });
    if (!(await registerAll(ctx, sid, [signer]))) return;
    await writeAndDelete(ctx, sid, { deletes, label: 'history', organization, signer, writes });
    await digestGate(ctx, sid, 'before-wipe');
    if (!(await injectStop(ctx, sid, victim, 'term'))) return;
    ctx.checkpoint();
    let wiped;
    try {
      wiped = await ctx.storeOps.wipe(victim);
    } catch (error) {
      ctx.run.assert({ assertionId: 'store.wiped', expected: `member ${victim}'s store erased`, observed: `refused: ${error.message}`, scenarioId: sid, status: STATUS.FAIL });
      await restartMember(ctx, sid, victim);
      return;
    }
    await ctx.run.writeJson(`store/${sid}-wipe.json`, wiped);
    ctx.run.assert({
      assertionId: 'store.wiped', evidence: `store/${sid}-wipe.json`, expected: `member ${victim}'s store directory emptied except ${['validator-keystore.properties', 'pq-identity.properties'].join(', ')}`,
      observed: `removed ${wiped.removed.length} entries (${wiped.before.count} files, ${wiped.before.bytes} bytes → ${wiped.after.count} files, ${wiped.after.bytes} bytes); kept ${wiped.kept.join(',') || 'nothing'}`,
      scenarioId: sid, status: pass(wiped.removed.length > 0 && wiped.after.count <= wiped.kept.length),
    });
    await writeAndDelete(ctx, sid, { deletes: 0, label: 'while-empty', organization, signer, writes: after });
    const offset = await logSize(ctx, victim);
    await restartMember(ctx, sid, victim, { deadlineMs: Number(params.bootstrapSeconds ?? 300) * 1_000 });
    const path = bootstrapPath(await logSince(ctx, victim, offset));
    await ctx.run.writeJson(`store/${sid}-bootstrap.json`, { inventory: await ctx.storeOps.inventory(victim).catch((error) => ({ error: error.message })), path });
    ctx.run.assert({
      assertionId: 'bootstrap.path', evidence: `store/${sid}-bootstrap.json`, expected: 'the empty member\'s bootstrap path is recorded (snapshot or log replay, from its log)', kind: 'diagnostic',
      observed: path, scenarioId: sid, status: path === 'unknown' ? STATUS.UNKNOWN : pass(path !== 'refused'),
    });
    const post = await gateSettled(ctx, sid, 'after-bootstrap', { deadlineMs: ctx.recoveryMs });
    if (!post.settled) return;
    await judge(ctx, sid);
    await digestGate(ctx, sid, 'after-bootstrap');
  });
}

// ---------------------------------------------------------------------------------------
// R6-05 snapshot validation: a snapshot is taken (small snapshotEntryInterval), the latest service
// snapshot of a stopped follower is corrupted (disposable root only), and the follower started once.
// Required: it refuses with a clear error, or it starts and the digest is identical (never silent).

async function observeStart(ctx, id, { deadlineMs, stableMs }) {
  const offset = await logSize(ctx, id);
  const start = await ctx.faults.member('start', id);
  const node = ctx.target.nodes[id];
  const started = Date.now();
  let upSince = null;
  while (Date.now() - started <= deadlineMs) {
    const proc = await processState(node);
    const alive = Boolean(start.pidAfter) && proc.pid === start.pidAfter && Boolean(proc.command);
    if (!alive) {
      const log = await logSince(ctx, id, offset);
      return { elapsedMs: Date.now() - started, error: refusalLine(log), path: bootstrapPath(log), start, verdict: 'refused' };
    }
    const health = await ctx.http.request(`${node.url}/health`, { timeout: 2_000 });
    if (health.status === 200) {
      upSince ??= Date.now();
      if (Date.now() - upSince >= stableMs) return { elapsedMs: Date.now() - started, path: bootstrapPath(await logSince(ctx, id, offset)), start, verdict: 'started' };
    } else {
      upSince = null;
    }
    await sleep(1_000);
  }
  return { elapsedMs: Date.now() - started, path: bootstrapPath(await logSince(ctx, id, offset)), start, verdict: 'hung' };
}

export async function snapshotValidation(base, params) {
  const sid = 'R6-05';
  const maxWrites = Number(params.snapshotWrites ?? 30);
  requireBudget(`${sid} operations`, maxWrites + 3, DESTRUCTIVE_BUDGET.ops);
  await guarded(base, params, sid, async (ctx) => {
    const pre = await gateSettled(ctx, sid, 'before');
    if (!pre.settled) return;
    const { all, followers } = leaderAndFollowers(ctx, pre.leader);
    const victim = followers.at(-1);
    const signer = harnessSigner(`${ctx.seed}/${sid}`);
    const organization = `R65${randomBytes(3).toString('hex')}`;
    if (!(await registerAll(ctx, sid, [signer]))) return;

    const config = await ctx.http.request(`${pre.leader.url}/v1/config`);
    const aeron = (config.json?.pids ?? []).find((entry) => String(entry.pid).endsWith('AeronClusterConfig'));
    const setting = (name) => aeron?.attributes?.find((attribute) => attribute.id === name)?.value ?? null;
    ctx.run.assert({
      assertionId: 'snapshot.settings', evidence: 'timeline.ndjson', expected: 'snapshotEntryInterval small enough for the budget (launch with OAK_CLUSTER_SNAPSHOT_ENTRY_INTERVAL)', kind: 'diagnostic',
      observed: `snapshotEntryInterval ${setting('snapshotEntryInterval') ?? '?'}, snapshotIntervalMs ${setting('snapshotIntervalMs') ?? '?'}`, scenarioId: sid,
      status: setting('snapshotEntryInterval') === null ? STATUS.UNKNOWN : pass(Number(setting('snapshotEntryInterval')) > 0 && Number(setting('snapshotEntryInterval')) <= maxWrites),
    });

    // Write until the victim logs a snapshot it took (every member snapshots at the same log position).
    const offset0 = await logSize(ctx, victim);
    let snapshotSeen = false;
    let written = 0;
    while (written < maxWrites && !snapshotSeen) {
      ctx.checkpoint();
      await runOp(ctx, { client: 'a', kind: 'write', label: `fill-${written}`, message: `oak harness ${sid} fill ${written} ${ctx.run.id}`, organization, signer });
      written += 1;
      if (written % 5 === 0 || written === maxWrites) {
        await sleep(500);
        snapshotSeen = /Snapshot written/.test(await logSince(ctx, victim, offset0));
      }
    }
    ctx.run.assert({
      assertionId: 'snapshot.taken', evidence: `logs/validator-${victim}.log`, expected: `member ${victim} took an Aeron snapshot (log "📸 Snapshot written") within ${maxWrites} writes`,
      observed: snapshotSeen ? `after ${written} writes` : `none after ${written} writes`, scenarioId: sid, status: snapshotSeen ? STATUS.PASS : STATUS.UNKNOWN,
      note: snapshotSeen ? '' : 'launch with OAK_CLUSTER_SNAPSHOT_ENTRY_INTERVAL ≤ snapshotWrites',
    });
    if (!snapshotSeen) return;
    // Entries after the snapshot: a write and a delete the log must replay beyond it.
    await writeAndDelete(ctx, sid, { deletes: 1, label: 'after-snapshot', organization, signer, writes: 1 });
    await digestGate(ctx, sid, 'before-corruption');
    if (!(await injectStop(ctx, sid, victim, 'term'))) return;
    ctx.checkpoint();

    let found;
    try {
      found = await ctx.storeOps.corruptSnapshot(victim, { bytes: Number(params.corruptBytes ?? 96), mode: params.corruption ?? 'truncate' });
    } catch (error) {
      found = { corrupted: null, error: error.message };
    }
    await ctx.run.writeJson(`store/${sid}-snapshot.json`, { ...found, inventory: await ctx.storeOps.inventory(victim).catch((error) => ({ error: error.message })) });
    ctx.run.assert({
      assertionId: 'snapshot.corrupted', evidence: `store/${sid}-snapshot.json`, expected: `the latest service snapshot of member ${victim} located (ClusterTool recording-log) and its first archive segment ${params.corruption ?? 'truncate'}d`,
      observed: found.corrupted ? `${found.corrupted.file.split('/').slice(-1)[0]} (recording ${found.snapshot.recordingId}, log position ${found.snapshot.logPosition}): ${found.corrupted.before.size} → ${found.corrupted.after.size} bytes, sha256 changed ${found.corrupted.before.sha256 !== found.corrupted.after.sha256}`
        : `not corrupted: ${found.error ?? (found.snapshot ? 'no segment file' : `no valid service snapshot in the recording log (ClusterTool exit ${found.tool?.exitCode ?? '?'})`)}`,
      scenarioId: sid, status: found.corrupted ? pass(found.corrupted.before.sha256 !== found.corrupted.after.sha256) : (found.error ? STATUS.FAIL : STATUS.UNKNOWN),
    });
    if (!found.corrupted) {
      await restartMember(ctx, sid, victim);
      return;
    }
    // One more write while it is down, then a single start, observed: refuse or recover.
    await writeAndDelete(ctx, sid, { deletes: 0, label: 'while-down', organization, signer, writes: 1 });
    const outcome = await observeStart(ctx, victim, { deadlineMs: Number(params.restoreSeconds ?? 300) * 1_000, stableMs: ctx.stableMs });
    await ctx.run.writeJson(`store/${sid}-restore.json`, outcome);
    const clear = outcome.verdict === 'started' || (outcome.verdict === 'refused' && Boolean(outcome.error));
    ctx.run.assert({
      assertionId: 'restore.clear-verdict', evidence: `store/${sid}-restore.json`,
      expected: 'with a corrupted snapshot the member either starts (then must converge) or refuses to start with a clear error; never hangs, never exits silently',
      observed: `${outcome.verdict} after ${outcome.elapsedMs}ms; path ${outcome.path}${outcome.error ? `; error: ${outcome.error}` : ''}`, scenarioId: sid, status: pass(clear),
    });
    if (outcome.verdict === 'started') {
      const post = await gateSettled(ctx, sid, 'after-restore', { deadlineMs: ctx.recoveryMs });
      if (!post.settled) return;
      await judge(ctx, sid);
      const comparison = await digestGate(ctx, sid, 'after-restore');
      ctx.run.assert({
        assertionId: 'restore.no-silent-divergence', evidence: 'exports/', expected: 'a member that started from the corrupted snapshot holds exactly the others\' state (strict digest of /)',
        observed: comparison ? (comparison.unknown.length ? 'export missing' : (comparison.equal ? 'identical' : 'DIVERGED')) : 'no digest', scenarioId: sid,
        status: !comparison || comparison.unknown.length ? STATUS.UNKNOWN : pass(comparison.equal),
      });
      return;
    }
    // Refused (or hung): repair by erasing the member and bootstrapping it, as cleanup (diagnostic only).
    if (params.repair === false) return;
    const repaired = await repairMember(ctx, sid, victim, all);
    await ctx.run.writeJson(`store/${sid}-repair.json`, repaired);
  });
}

async function repairMember(ctx, sid, id, all) {
  const record = { member: id };
  try {
    await ctx.faults.member('kill', id);
    await waitMemberDown(ctx.http, ctx.target.nodes[id], { deadlineMs: 60_000 });
    record.wipe = await ctx.storeOps.wipe(id);
    record.start = await ctx.faults.member('start', id);
    record.settled = await waitSettled(ctx.http, ctx.target, { deadlineMs: ctx.recoveryMs });
  } catch (error) {
    record.error = error.message;
  }
  await ctx.run.event('cleanup.repair', { error: record.error ?? null, member: id, settled: record.settled?.settled ?? false });
  ctx.run.assert({
    assertionId: 'cleanup.repaired', evidence: `store/${sid}-repair.json`, expected: `cleanup: member ${id} erased and bootstrapped so the cluster settles again (never changes the verdict)`, kind: 'diagnostic',
    observed: record.error ?? (record.settled?.settled ? `settled after ${record.settled.elapsedMs}ms` : `not settled: ${record.settled?.last}`), scenarioId: sid,
    status: pass(!record.error && record.settled?.settled),
  });
  // Settled means one agreed leader, not that the erased member has replayed the log (R6-05, 2026-12-18:
  // exported 2.5 s after its start, mid-replay, 134 of 155 nodes).
  if (record.settled?.settled) await digestGate(ctx, sid, 'after-repair', { members: all, required: false, settleMs: ctx.recoveryMs });
  return record;
}

// ---------------------------------------------------------------------------------------
// B7 bounded backpressure: two clients, at most 200 attempts, against a cluster launched with
// small queue limits. Overload must be governed (429/503 with a code), no 5xx otherwise, no process
// death; every accepted operation terminal; queues back to their baseline within 300 s; convergence.

// payloadSpoolBytes is not a drain gauge: a committed proposal keeps its spooled payload until the queue's
// processed retention (processed.retention.ms, 10 min by default) has passed and durability is ACKED or FAILED
// (ProposalQueueManagerOptimized.cleanupTerminalProposals), so it outlives the 300 s drain by design.
export const DRAIN_GAUGES = Object.freeze([
  'pendingCount', 'mempoolPendingCount', 'unverifiedQueueSize', 'batchQueueSize', 'releaseReadyProposalCount', 'releaseReadyBatchCount',
  'backpressurePendingCount', 'backpressureOverflowProposalCount', 'backpressureOverflowBatchCount', 'persistencePendingChanges',
]);

const COUNTERS = ['payloadOverloadRejectCount', 'backpressureTimeoutCount', 'backpressureReconciliationCount', 'totalFinalizedCountLifetime', 'totalRejectedCountLifetime'];

export async function queueSnapshots(ctx, members = null) {
  const nodes = members ? members.map((id) => ctx.target.nodes[id]) : ctx.target.nodes;
  return Promise.all(nodes.map(async (node) => {
    const response = await ctx.http.request(`${node.url}/v1/ops/snapshots/queue`);
    return { data: response.status === 200 ? (response.json?.data ?? null) : null, id: node.id, status: response.status };
  }));
}

function queueSetting(configJson, name) {
  const queue = (configJson?.pids ?? []).find((entry) => String(entry.pid).endsWith('ProposalQueueTuningConfig'));
  const value = queue?.attributes?.find((attribute) => attribute.id === name)?.value;
  return value === undefined || value === null ? null : Number(value);
}

export async function backpressure(base, params) {
  const sid = 'B7-01';
  const attempts = Number(params.attempts ?? 200);
  const clients = Number(params.clients ?? 2);
  const perClient = Number(params.concurrencyPerClient ?? 4);
  requireBudget('B7 attempts', attempts, DESTRUCTIVE_BUDGET.attempts);
  requireBudget('B7 clients', clients, DESTRUCTIVE_BUDGET.clients);
  requireBudget('B7 concurrency per client', perClient, DESTRUCTIVE_BUDGET.concurrencyPerClient);
  const caps = {
    backpressureTimeoutMs: Number(params.maxBackpressureTimeoutMs ?? 2_000),
    hardMaxPending: Number(params.maxHardPending ?? 256),
    maxPending: Number(params.maxPendingMessages ?? 64),
    spillBytes: Number(params.maxSpillBytes ?? 64 * 1024 * 1024),
  };
  const drainMs = Number(params.drainSeconds ?? 300) * 1_000;
  const gauges = params.drainGauges ?? DRAIN_GAUGES;
  await guarded(base, params, 'B7', async (ctx) => {
    const pre = await gateSettled(ctx, sid, 'before');
    if (!pre.settled) return;

    // Precondition: the cluster runs with small limits (B7 never brute-forces default limits).
    const configs = await Promise.all(ctx.target.nodes.map(async (node) => ({ id: node.id, json: (await ctx.http.request(`${node.url}/v1/config`)).json })));
    const limits = configs.map(({ id, json }) => ({
      backpressureTimeoutMs: queueSetting(json, 'backpressure.timeout.ms'), hardMaxPending: queueSetting(json, 'hard.max.pending.proposals'), id,
      maxPending: queueSetting(json, 'max.pending.messages'), spillBytes: queueSetting(json, 'payload.spill.max.bytes'),
    }));
    await ctx.run.writeJson('queue/B7-limits.json', { caps, limits });
    const small = limits.every((entry) => entry.maxPending !== null && entry.maxPending <= caps.maxPending
      && entry.backpressureTimeoutMs !== null && entry.backpressureTimeoutMs <= caps.backpressureTimeoutMs
      && entry.hardMaxPending !== null && entry.hardMaxPending <= caps.hardMaxPending);
    ctx.run.assert({
      assertionId: 'limits.small', evidence: 'queue/B7-limits.json',
      expected: `every member runs max.pending.messages ≤ ${caps.maxPending}, backpressure.timeout.ms ≤ ${caps.backpressureTimeoutMs}, hard.max.pending.proposals ≤ ${caps.hardMaxPending} (launch env in the campaigns README)`,
      observed: limits.map((entry) => `${entry.id}: pending ${entry.maxPending ?? '?'}, timeout ${entry.backpressureTimeoutMs ?? '?'}, hard ${entry.hardMaxPending ?? '?'}`).join('; '),
      scenarioId: sid, status: limits.some((entry) => entry.maxPending === null || entry.hardMaxPending === null) ? STATUS.UNKNOWN : pass(small),
    });
    ctx.run.assert({
      assertionId: 'limits.spill', evidence: 'queue/B7-limits.json', expected: `payload.spill.max.bytes ≤ ${caps.spillBytes}`, kind: 'diagnostic',
      observed: limits.map((entry) => `${entry.id}: ${entry.spillBytes ?? '?'}`).join('; '), scenarioId: sid,
      status: limits.some((entry) => entry.spillBytes === null) ? STATUS.UNKNOWN : pass(limits.every((entry) => entry.spillBytes <= caps.spillBytes)),
    });
    if (!small) return;

    const baseline = await queueSnapshots(ctx);
    const pidsBefore = await Promise.all(ctx.target.nodes.map(processState));
    const logOffsets = await Promise.all(ctx.target.nodes.map((node) => logSize(ctx, node.id)));
    await ctx.run.writeJson('queue/B7-baseline.json', baseline);
    const names = ['a', 'b'].slice(0, clients);
    const signers = Object.fromEntries(names.map((name) => [name, harnessSigner(`${ctx.seed}/B7/${name}`)]));
    const tag = randomBytes(3).toString('hex');
    if (!(await registerAll(ctx, sid, Object.values(signers)))) return;

    // Open-loop traffic: each client keeps `perClient` requests outstanding, without waiting for outcomes.
    let issued = 0;
    let stop = false;
    let abort = null;
    const trafficStarted = Date.now();
    const trafficMs = Number(params.trafficSeconds ?? 120) * 1_000;
    const worker = async (client) => {
      while (!stop && issued < attempts && Date.now() - trafficStarted <= trafficMs) {
        try {
          ctx.checkpoint();
        } catch (error) {
          abort = error;
          stop = true;
          return;
        }
        const index = issued;
        issued += 1;
        await submitOp(ctx, {
          client, kind: 'write', label: `${client}-${index}`, leaderUrl: pre.leader.url, message: `oak harness B7 ${client} ${index} ${ctx.run.id}`,
          organization: `B7${client}${tag}`, signer: signers[client],
        });
      }
    };
    await Promise.all(names.flatMap((client) => Array.from({ length: perClient }, () => worker(client))));
    const trafficEndedAt = Date.now();
    await ctx.run.event('traffic.end', { attempts: issued, elapsedMs: trafficEndedAt - trafficStarted, aborted: Boolean(abort) });
    if (abort) throw abort;

    const ops = ctx.history;
    const accepted = ops.filter((op) => op.accepted !== false && (op.httpStatus === 200 || op.httpStatus === 202));
    const governed = ops.filter((op) => (op.httpStatus === 429 || op.httpStatus === 503) && op.errorCode);
    const other = ops.filter((op) => !accepted.includes(op) && !governed.includes(op));
    const byAnswer = {};
    for (const op of ops) {
      const key = `${op.httpStatus}${op.errorCode ? ` ${op.errorCode}` : ''}`;
      byAnswer[key] = (byAnswer[key] ?? 0) + 1;
    }
    await ctx.run.writeJson('queue/B7-answers.json', { attempts: issued, byAnswer, elapsedMs: trafficEndedAt - trafficStarted });
    ctx.run.assert({
      assertionId: 'overload.governed', evidence: 'queue/B7-answers.json', expected: 'every answer is 202, or a governed rejection: 429/503 with a code (no other 4xx, no 5xx, no transport failure)',
      observed: `${issued} attempts: ${Object.entries(byAnswer).map(([key, count]) => `${key}×${count}`).join(', ')}`, scenarioId: sid, status: pass(other.length === 0),
    });
    ctx.run.assert({
      assertionId: 'overload.reached', evidence: 'queue/B7-answers.json', expected: 'the bounded traffic reached the small limits: at least one governed rejection',
      observed: `${governed.length} governed rejection(s)${governed.length ? ` (${[...new Set(governed.map((op) => op.errorCode))].join(', ')})` : ''}`, scenarioId: sid,
      status: governed.length > 0 ? STATUS.PASS : STATUS.UNKNOWN, note: governed.length ? '' : 'no overload: lower the limits or raise concurrencyPerClient (≤8)',
    });

    // B7-02: every accepted operation terminal, queues back to baseline, state proof.
    const drainStarted = Date.now();
    let open = accepted.filter((op) => !op.outcome);
    while (open.length && Date.now() - drainStarted <= drainMs) {
      ctx.checkpoint();
      await pool(open, 8, async (op) => {
        const { response } = await fetchOperation(ctx.http, ctx.target, op.id);
        const verdict = classifyOperation(response?.status === 200 ? response.json : null);
        if (verdict) {
          op.outcome = verdict.outcome;
          op.returnedAt = ctx.clock();
          if (verdict.reason) op.reason = verdict.reason;
        }
      });
      open = open.filter((op) => !op.outcome);
      if (open.length) await sleep(1_000);
    }
    for (const op of open) {
      op.outcome = OUTCOME.UNKNOWN;
      op.reason = `not terminal within ${drainMs / 1_000}s`;
    }
    ctx.run.assert({
      assertionId: 'accepted.terminal', evidence: 'ledger.ndjson', expected: `every accepted operation (${accepted.length}) reaches COMMITTED, REJECTED or FAILED within ${drainMs / 1_000}s of the traffic`,
      observed: `${outcomeCounts(accepted)} after ${Date.now() - drainStarted}ms`, scenarioId: 'B7-02', status: accepted.length === 0 ? STATUS.UNKNOWN : pass(open.length === 0),
    });

    let drained = false;
    let last = [];
    while (Date.now() - trafficEndedAt <= drainMs) {
      last = await queueSnapshots(ctx);
      const known = last.every((entry) => entry.data && gauges.some((gauge) => typeof entry.data[gauge] === 'number'));
      drained = known && last.every((entry) => gauges.every((gauge) => {
        const now = entry.data[gauge];
        const before = baseline.find((prior) => prior.id === entry.id)?.data?.[gauge];
        return typeof now !== 'number' || now <= Math.max(0, typeof before === 'number' ? before : 0);
      }));
      if (drained) break;
      await sleep(2_000);
    }
    await ctx.run.writeJson('queue/B7-drain.json', { baseline, gauges, last });
    const residue = last.flatMap((entry) => gauges.filter((gauge) => typeof entry.data?.[gauge] === 'number' && entry.data[gauge] > Math.max(0, baseline.find((prior) => prior.id === entry.id)?.data?.[gauge] ?? 0)).map((gauge) => `${entry.id}:${gauge}=${entry.data[gauge]}`));
    ctx.run.assert({
      assertionId: 'queues.baseline', evidence: 'queue/B7-drain.json', expected: `every queue, overflow, persistence and spool gauge on every member back to its baseline within ${drainMs / 1_000}s of the traffic`,
      observed: drained ? `baseline after ${Date.now() - trafficEndedAt}ms` : (last.some((entry) => !entry.data) ? `queue snapshot missing on ${last.filter((entry) => !entry.data).map((entry) => entry.id).join(',')}` : `not drained: ${residue.join(', ') || 'no gauges'}`),
      scenarioId: 'B7-02', status: drained ? STATUS.PASS : (last.some((entry) => !entry.data) ? STATUS.UNKNOWN : STATUS.FAIL),
    });

    ctx.run.assert({
      assertionId: 'spool.retention', evidence: 'queue/B7-drain.json', kind: 'diagnostic',
      expected: 'payloads spooled for committed proposals remain until the processed retention (10 min by default) passes, then are deleted',
      observed: last.map((entry) => `${entry.id}:${typeof entry.data?.payloadSpoolBytes === 'number' ? entry.data.payloadSpoolBytes : '?'}B`).join(' '),
      scenarioId: 'B7-02', status: STATUS.PASS,
    });

    const pidsAfter = await Promise.all(ctx.target.nodes.map(processState));
    const replaced = pidsAfter.filter((proc, index) => !proc.pid || proc.pid !== pidsBefore[index].pid || !proc.command);
    ctx.run.assert({
      assertionId: 'processes.survived', evidence: 'timeline.ndjson', expected: 'no validator process exited or was replaced under the overload',
      observed: pidsAfter.map((proc, index) => `${index}:${pidsBefore[index].pid}→${proc.pid ?? 'none'}`).join(' '), scenarioId: sid, status: pass(replaced.length === 0),
    });
    const fatal = [];
    for (const node of ctx.target.nodes) {
      const text = await logSince(ctx, node.id, logOffsets[node.id]);
      const line = text.split('\n').find((entry) => /OutOfMemoryError|Too many open files|FATAL|MediaDriver.*(?:crash|terminat)/i.test(entry));
      if (line) fatal.push(`${node.id}: ${line.trim().slice(0, 160)}`);
    }
    ctx.run.assert({
      assertionId: 'logs.no-fatal', evidence: 'logs/', expected: 'no OOM, "Too many open files", fatal or MediaDriver crash in any validator log during the run',
      observed: fatal.length ? fatal.join('; ') : 'none', scenarioId: sid, status: pass(fatal.length === 0),
    });

    const settled = await gateSettled(ctx, 'B7-02', 'after-drain', { deadlineMs: ctx.recoveryMs });
    if (!settled.settled) return;
    const { result } = await judge(ctx, 'B7-02');
    await digestGate(ctx, 'B7-02', 'final');

    // B7-03: counters are observed and compared, never used as the proof.
    const after = await queueSnapshots(ctx);
    const leaderBefore = baseline.find((entry) => entry.id === pre.leader.id)?.data ?? {};
    const leaderAfter = after.find((entry) => entry.id === pre.leader.id)?.data ?? {};
    const deltas = Object.fromEntries(COUNTERS.map((name) => [name, typeof leaderAfter[name] === 'number' && typeof leaderBefore[name] === 'number' ? leaderAfter[name] - leaderBefore[name] : null]));
    const committed = accepted.filter((op) => op.outcome === OUTCOME.COMMITTED).length;
    await ctx.run.writeJson('queue/B7-accounting.json', { client: { accepted: accepted.length, committed, governed: governed.length }, deltas });
    ctx.run.assert({
      assertionId: 'accounting.matches', evidence: 'queue/B7-accounting.json', expected: 'the leader\'s overload-reject and finalized counters moved by the client-side counts (governed rejections, COMMITTED)', kind: 'diagnostic',
      observed: `overload rejects +${deltas.payloadOverloadRejectCount ?? '?'} vs ${governed.length} governed; finalized +${deltas.totalFinalizedCountLifetime ?? '?'} vs ${committed} committed`,
      scenarioId: 'B7-03',
      status: deltas.payloadOverloadRejectCount === null || deltas.totalFinalizedCountLifetime === null ? STATUS.UNKNOWN
        : pass(deltas.payloadOverloadRejectCount === governed.length && deltas.totalFinalizedCountLifetime >= committed),
    });
    ctx.run.assert({
      assertionId: 'state-proof', evidence: 'history/B7-02.md',
      expected: 'the outcome of the overload is proven per operation (each accepted proposal\'s own status) and by state (history check), never by counters alone',
      observed: `${accepted.length} accepted proposals resolved by their status; history check ${result.verdict}`, scenarioId: 'B7-03',
      status: open.length ? STATUS.UNKNOWN : (result.verdict === 'PASS' ? STATUS.PASS : (result.verdict === 'UNKNOWN' ? STATUS.UNKNOWN : STATUS.FAIL)),
    });
  }, { processDeath: true });
}

export const SCENARIOS = Object.freeze({
  backpressure,
  'crash-windows': crashWindows,
  'empty-follower-bootstrap': emptyFollowerBootstrap,
  'snapshot-validation': snapshotValidation,
  'stale-follower-replay': staleFollowerReplay,
});
