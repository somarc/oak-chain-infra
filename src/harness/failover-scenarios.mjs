// Phase 3 process faults not covered by fault-scenarios.mjs (risk class C), charter §7: S3-03 follower
// STOP (a SIGSTOP pause, then SIGCONT) and S3-06 warm failover loop (bounded consecutive leader TERMs).
// Both go through lifecycle/member.sh only (faults.mjs: pause|resume|stop|start, PID identity checked),
// start and end on a settled cluster, record a history (one entry per proposal) and judge it with the
// offline history checker (history.mjs) and the strict digest.
//
// SIGSTOP/SIGKILL are process faults, not an Aeron network partition (charter §7 phase 3).

import { randomBytes } from 'node:crypto';

import { harnessSigner, OUTCOME } from './client.mjs';
import { DRAIN_GAUGES, pauseMember, queueSnapshots } from './destructive-scenarios.mjs';
import { STATUS } from './evidence.mjs';
import { context as faultContext, gateSettled, injectStop, logSince, logSize, restartMember, waitVisible } from './fault-scenarios.mjs';
import { waitMemberDown } from './faults.mjs';
import { checkHistory, VERDICT } from './history.mjs';
import { allCommittedStatus, finishWithDigest, historyContext, judge, observe, outcomeCounts, registerAll, runOp } from './ordering-scenarios.mjs';
import { processState } from './target.mjs';

const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const parentOf = (nodePath) => nodePath.slice(0, nodePath.lastIndexOf('/')) || '/';

function brief(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// Charter §7 phase 3 budgets: ≤10 operations for S3-03; S3-06 "2 cycles Mac default", at most 5 here,
// each with at most 5 writes, ≤50 operations in all (§3.3 class B/C bound).
export const FAILOVER_BUDGET = Object.freeze({ cycles: 5, ops: 50, pauseOps: 10, writesPerCycle: 5 });

function requireBudget(label, value, limit) {
  if (!(value >= 0) || value > limit) throw new Error(`${label} is ${value}; its budget is 0-${limit} (charter §4.1, §7 phase 3)`);
}

function scenarioContext(base, params) {
  const ctx = { ...historyContext(base, params), ...faultContext(base, params) };
  ctx.paused = new Set();
  ctx.electionMs = Number(params.electionSeconds ?? 90) * 1_000;
  return ctx;
}

const committedRows = (ops) => ops.filter((op) => op.kind === 'write' && op.outcome === OUTCOME.COMMITTED).map((op) => ({ storagePath: op.path }));

// Queue gauges on every member back to (at most) their baseline within the deadline.
async function queuesBack(ctx, baseline, deadlineMs, gauges = DRAIN_GAUGES) {
  const started = Date.now();
  let residue = ['no sample'];
  while (Date.now() - started <= deadlineMs) {
    const last = await queueSnapshots(ctx);
    residue = last.flatMap((entry) => (entry.data ? gauges.filter((gauge) => typeof entry.data[gauge] === 'number'
      && entry.data[gauge] > Math.max(0, baseline.find((prior) => prior.id === entry.id)?.data?.[gauge] ?? 0)).map((gauge) => `${entry.id}:${gauge}=${entry.data[gauge]}`) : [`${entry.id}: snapshot missing`]));
    if (residue.length === 0) return { back: true, elapsedMs: Date.now() - started, residue };
    await sleep(1_000);
  }
  return { back: false, elapsedMs: Date.now() - started, residue };
}

// ---------------------------------------------------------------------------------------
// S3-03 follower STOP: one follower SIGSTOPped while the majority commits; SIGCONT; it catches up.
//
// Aeron liveness bounds the pause: a member stopped longer than the cluster's service interval (10 s)
// fail-stops when resumed ("ConductorServiceTimeoutException: FATAL - service interval exceeded", then
// AeronClusterFailureCoordinator shuts the process down; seen on a real run of jar 0feb542bb8). The default
// pause is 6 s and a pause over PAUSE_LIMIT_SECONDS is refused, unless the campaign sets expectFailStop: then
// the pause is held past the interval on purpose, the member must fail-stop cleanly after SIGCONT (its
// process exits, its log names the FATAL reason), and it is restarted as a supervisor would
// (member.sh start) and must catch up to the identical state.

export const AERON_SERVICE_INTERVAL_SECONDS = 10;
export const PAUSE_LIMIT_SECONDS = 9;
const FAIL_STOP_LINE = /service interval exceeded|ConductorServiceTimeoutException|AeronClusterFailureCoordinator/;

// `serviceIntervalSeconds` (default Aeron's 10 s) sets the limit: a pause may last at most 90% of it.
export function pausePlan(params = {}) {
  const intervalSeconds = Number(params.serviceIntervalSeconds ?? AERON_SERVICE_INTERVAL_SECONDS);
  const limitSeconds = intervalSeconds * (PAUSE_LIMIT_SECONDS / AERON_SERVICE_INTERVAL_SECONDS);
  const pauseSeconds = Number(params.pauseSeconds ?? 6);
  const expectFailStop = params.expectFailStop === true;
  if (!(pauseSeconds > 0)) throw new Error(`S3-03 pauseSeconds is ${pauseSeconds}; it must be positive`);
  if (!expectFailStop && pauseSeconds > limitSeconds) {
    throw new Error(`S3-03 pauseSeconds is ${pauseSeconds}; a pause over ${limitSeconds}s exceeds Aeron's ${intervalSeconds}s service interval and fail-stops the member on resume. Set expectFailStop (campaign s3-follower-pause-failstop) to test that on purpose.`);
  }
  if (expectFailStop && pauseSeconds <= intervalSeconds) {
    throw new Error(`S3-03 expectFailStop needs pauseSeconds above Aeron's ${intervalSeconds}s service interval (got ${pauseSeconds})`);
  }
  return { expectFailStop, intervalMs: intervalSeconds * 1_000, limitMs: limitSeconds * 1_000, pauseMs: pauseSeconds * 1_000 };
}

export async function followerPause(base, params) {
  const sid = 'S3-03';
  const before = Number(params.writesBefore ?? 2);
  const writes = Number(params.writes ?? 3);
  requireBudget(`${sid} operations`, before + writes, FAILOVER_BUDGET.pauseOps);
  const { expectFailStop, intervalMs, limitMs, pauseMs } = pausePlan(params);
  const ctx = scenarioContext(base, params);
  const catchUpMs = Number(params.catchUpSeconds ?? 90) * 1_000;
  const getProcess = base.processState ?? processState;
  // Writing stops at 60% of the pause so the majority checks and the resume still land inside it.
  const writeWindowMs = Math.min(pauseMs, limitMs) * 0.6;
  try {
    const pre = await gateSettled(ctx, sid, 'before-pause');
    if (!pre.settled) return;
    const all = ctx.target.nodes.map((node) => node.id);
    const followers = all.filter((id) => id !== pre.leader.id);
    const victim = followers.at(-1);
    const majority = all.filter((id) => id !== victim);
    const signer = harnessSigner(`${ctx.seed}/${sid}`);
    const organization = `S33${randomBytes(3).toString('hex')}`;
    await ctx.run.event('scenario.start', { expectFailStop, leader: pre.leader.id, pauseMs, scenarioId: sid, victim, writes });
    if (!(await registerAll(ctx, sid, [signer]))) return;
    const first = [];
    for (let index = 0; index < before; index += 1) {
      first.push(await runOp(ctx, { client: 'a', kind: 'write', label: `before-${index}`, message: `oak harness ${sid} before ${index} ${ctx.run.id}`, organization, signer }));
    }
    const baseline = await queueSnapshots(ctx);
    const pidBefore = (await getProcess(ctx.target.nodes[victim])).pid ?? null;
    const logOffset = await logSize(ctx, victim);

    if (!(await pauseMember(ctx, sid, 'pause', victim))) return;
    const pausedAt = Date.now();
    const during = [];
    for (let index = 0; index < writes && Date.now() - pausedAt < writeWindowMs; index += 1) {
      during.push(await runOp(ctx, { client: 'a', kind: 'write', label: `paused-${index}`, leaderUrl: ctx.target.nodes[pre.leader.id].url, message: `oak harness ${sid} paused ${index} ${ctx.run.id}`, organization, signer }));
    }
    ctx.run.assert({
      assertionId: 'majority.commits', evidence: 'ledger.ndjson', expected: `${writes} writes COMMITTED by the majority (members ${majority.join(',')}) while member ${victim} is paused, within ${Math.round(writeWindowMs) / 1_000}s`,
      observed: `${outcomeCounts(during)} in ${Date.now() - pausedAt}ms`, scenarioId: sid,
      status: during.length < writes ? STATUS.FAIL : allCommittedStatus(during),
    });

    // A paused process is not a partition: the majority must still call the cluster healthy with quorum.
    const views = await Promise.all(majority.map(async (id) => {
      const node = ctx.target.nodes[id];
      const [health, state] = await Promise.all([ctx.http.request(`${node.url}/health`), ctx.http.request(`${node.url}/v1/aeron/cluster-state`)]);
      return { clusterHealthy: health.json?.clusterHealthy ?? null, hasQuorum: state.json?.quorum?.hasQuorum ?? null, id, reachable: health.json?.reachableCount ?? null, status: health.status };
    }));
    await ctx.run.appendSample({ kind: 'pause.majority', views });
    ctx.run.assert({
      assertionId: 'majority.no-false-partition', evidence: 'samples.ndjson', expected: `while member ${victim} is paused, members ${majority.join(',')} answer /health 200 with clusterHealthy=true and Aeron quorum.hasQuorum=true`,
      observed: views.map((view) => `${view.id}: http ${view.status} healthy ${view.clusterHealthy} quorum ${view.hasQuorum}`).join(' | '), scenarioId: sid,
      status: pass(views.every((view) => view.status === 200 && view.clusterHealthy === true && view.hasQuorum === true)),
    });
    ctx.run.assert({
      assertionId: 'majority.reachable', evidence: 'samples.ndjson', expected: `reachableCount ${majority.length} on the majority (the paused member stops answering the peer probe)`, kind: 'diagnostic',
      observed: views.map((view) => `${view.id}:${view.reachable}`).join(' '), scenarioId: sid, status: pass(views.every((view) => view.reachable === majority.length)),
    });
    // Only the leader: asking the paused member waits out its timeout inside the pause budget.
    const leaderQueue = (await queueSnapshots(ctx, [pre.leader.id])).find((entry) => entry.id === pre.leader.id)?.data ?? null;
    const held = leaderQueue ? Math.max(...DRAIN_GAUGES.filter((gauge) => typeof leaderQueue[gauge] === 'number' && gauge !== 'payloadSpoolBytes').map((gauge) => leaderQueue[gauge]), 0) : null;
    ctx.run.assert({
      assertionId: 'queues.bounded', evidence: 'samples.ndjson', expected: `while paused, no leader queue gauge exceeds the ${writes} writes issued`,
      observed: held === null ? 'leader queue snapshot missing' : `max gauge ${held}`, scenarioId: sid, status: held === null ? STATUS.FAIL : pass(held <= writes),
    });

    if (expectFailStop) {
      const remaining = pausedAt + pauseMs - Date.now();
      if (remaining > 0) await sleep(remaining);
    }
    const pausedMs = Date.now() - pausedAt;
    ctx.run.assert({
      assertionId: 'pause.duration', evidence: 'timeline.ndjson',
      expected: expectFailStop ? `the pause outlasts Aeron's ${intervalMs / 1_000}s service interval (${pauseMs / 1_000}s planned)` : `the pause stays under ${limitMs / 1_000}s (Aeron's service interval is ${intervalMs / 1_000}s)`,
      observed: `${pausedMs}ms`, scenarioId: sid, status: pass(expectFailStop ? pausedMs > intervalMs : pausedMs <= limitMs),
    });
    await ctx.run.event('pause.window', { member: victim, pausedMs });

    if (expectFailStop) {
      const result = await ctx.faults.member('resume', victim);
      ctx.paused.delete(victim);
      const down = await waitMemberDown(ctx.http, ctx.target.nodes[victim], { deadlineMs: Number(params.failStopSeconds ?? 60) * 1_000 });
      const reason = String(await logSince(ctx, victim, logOffset)).split('\n').find((line) => FAIL_STOP_LINE.test(line)) ?? null;
      ctx.run.assert({
        assertionId: 'failstop.exits', evidence: 'timeline.ndjson', expected: `after SIGCONT member ${victim} fail-stops: its process exits and its port closes within ${Number(params.failStopSeconds ?? 60)}s`,
        observed: `resume exit ${result.exitCode}; down=${down.down} after ${down.elapsedMs}ms`, scenarioId: sid, status: pass(down.down),
      });
      ctx.run.assert({
        assertionId: 'failstop.reason-logged', evidence: 'logs', expected: 'its log names the liveness failure (service interval exceeded / AeronClusterFailureCoordinator)',
        observed: reason ? reason.trim().slice(0, 200) : 'no such line since the pause', scenarioId: sid, status: pass(Boolean(reason)),
      });
      if (down.down) await restartMember(ctx, sid, victim);
    } else {
      // SIGCONT; the member must answer /health again and keep its pid through a short survival window.
      // A member that fail-stops anyway (the pause was too long for this host) is restarted as a supervisor
      // would, so the cluster is left settled; the survival row records the failure.
      const node = ctx.target.nodes[victim];
      const result = await ctx.faults.member('resume', victim);
      ctx.paused.delete(victim);
      const resumedAt = Date.now();
      let health = 0;
      let proc = await getProcess(node);
      while (Date.now() - resumedAt <= 30_000 && proc.pid && proc.pid === pidBefore) {
        health = (await ctx.http.request(`${node.url}/health`, { timeout: 2_000 })).status;
        if (health === 200) break;
        await sleep(250);
        proc = await getProcess(node);
      }
      if (health === 200) {
        await sleep(Number(params.survivalSeconds ?? 3) * 1_000);
        proc = await getProcess(node);
        health = (await ctx.http.request(`${node.url}/health`, { timeout: 2_000 })).status;
      }
      const survived = Boolean(proc.pid) && proc.pid === pidBefore && health === 200;
      ctx.run.assert({
        assertionId: 'resume.survived', evidence: 'timeline.ndjson', expected: `member ${victim} answers /health after SIGCONT and keeps its pid (no fail-stop)`,
        observed: `resume exit ${result.exitCode}; pid ${pidBefore} → ${proc.pid ?? 'none'}; /health ${health}`, scenarioId: sid, status: pass(result.exitCode === 0 && survived),
      });
      if (!proc.pid || proc.pid !== pidBefore) {
        await ctx.run.event('member.fail-stopped', { member: victim, pidAfter: proc.pid ?? null, pidBefore });
        await restartMember(ctx, sid, victim);
      }
    }

    const caughtUp = await waitVisible(ctx, committedRows([...first, ...during]), [victim], catchUpMs);
    ctx.run.assert({
      assertionId: 'catch-up', evidence: 'ledger.ndjson', expected: `member ${victim} holds every committed write within ${catchUpMs / 1_000}s of ${expectFailStop ? 'its restart' : 'SIGCONT'}`,
      observed: `${caughtUp.filter(Boolean).length}/${caughtUp.length} after a ${pausedMs}ms pause`, scenarioId: sid,
      status: caughtUp.length === 0 ? STATUS.UNKNOWN : pass(caughtUp.every(Boolean)),
    });
    const post = await gateSettled(ctx, sid, 'after-resume', { deadlineMs: ctx.recoveryMs });
    ctx.run.assert({
      assertionId: 'leader-unchanged', expected: `leadership stays on member ${pre.leader.id} through a follower pause`, kind: 'diagnostic',
      observed: `member ${post.leader?.id ?? '-'}`, scenarioId: sid, status: post.settled ? pass(post.leader.id === pre.leader.id) : STATUS.UNKNOWN,
    });
    const drained = await queuesBack(ctx, baseline, Number(params.drainSeconds ?? 90) * 1_000);
    ctx.run.assert({
      assertionId: 'queues.baseline', evidence: 'samples.ndjson', expected: 'every queue gauge on every member back to its pre-pause value after the resume',
      observed: drained.back ? `baseline after ${drained.elapsedMs}ms` : brief(drained.residue), scenarioId: sid, status: pass(drained.back),
    });
    if (!post.settled) return;
    const { observation } = await judge(ctx, sid);
    await finishWithDigest(ctx, sid, observation);
  } finally {
    for (const id of [...ctx.paused]) {
      const result = await ctx.faults.member('resume', id).catch((error) => ({ error: error.message, exitCode: 1 }));
      ctx.paused.delete(id);
      await ctx.run.event('cleanup.resume', { exitCode: result.exitCode, member: id });
    }
  }
}

// ---------------------------------------------------------------------------------------
// S3-06 warm failover loop: N consecutive leader TERMs (default 3), writes through each new leader, the
// old leader restarted and the cluster settled after each; every cycle reconciled in full.

// Every member's internal ingress client (AeronInternalIngressClientManager.diagnostics), twice, `gapMs`
// apart: no reconnect in progress, and the same session and connect time (no reconnect loop).
async function ingressStability(ctx, gapMs) {
  const read = () => Promise.all(ctx.target.nodes.map(async (node) => (await ctx.http.request(`${node.url}/v1/aeron/cluster-state`)).json?.internalIngressClient ?? null));
  const first = await read();
  await sleep(gapMs);
  const second = await read();
  const problems = ctx.target.nodes.flatMap((node, index) => {
    const a = first[index];
    const b = second[index];
    if (!a || !b) return [`${node.id}: internalIngressClient missing`];
    const out = [];
    if (a.reconnectInProgress !== false || b.reconnectInProgress !== false) out.push(`${node.id}: reconnectInProgress ${a.reconnectInProgress}/${b.reconnectInProgress}`);
    if (a.sessionId !== b.sessionId) out.push(`${node.id}: session ${a.sessionId} → ${b.sessionId}`);
    if (a.lastConnectAt !== b.lastConnectAt) out.push(`${node.id}: reconnected (${a.lastConnectAt} → ${b.lastConnectAt})`);
    return out;
  });
  return { first, problems, second };
}

// The history so far against what every member holds, retried until it passes or the deadline.
async function reconcileNow(ctx, deadlineMs) {
  const scopes = [...new Set(ctx.history.filter((op) => op.path).map((op) => parentOf(op.path)))].sort();
  const started = Date.now();
  let result;
  for (;;) {
    const observation = await observe(ctx.http, ctx.target, scopes);
    result = checkHistory({ observation, ops: ctx.history });
    if (result.verdict === VERDICT.PASS || Date.now() - started > deadlineMs) return result;
    await sleep(1_000);
  }
}

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null;
};

export async function warmFailoverLoop(base, params) {
  const sid = 'S3-06';
  const cycles = Number(params.cycles ?? 3);
  const perCycle = Number(params.writesPerCycle ?? 2);
  const before = Number(params.writesBefore ?? 2);
  requireBudget(`${sid} cycles`, cycles, FAILOVER_BUDGET.cycles);
  requireBudget(`${sid} writes per cycle`, perCycle, FAILOVER_BUDGET.writesPerCycle);
  requireBudget(`${sid} operations`, before + cycles * perCycle, FAILOVER_BUDGET.ops);
  if (cycles < 1) throw new Error(`${sid} needs at least one cycle`);
  const mode = params.mode === 'kill' ? 'kill' : 'term';
  const ctx = scenarioContext(base, params);
  const gapMs = Number(params.ingressStableSeconds ?? 5) * 1_000;
  const all = ctx.target.nodes.map((node) => node.id);
  let current = await gateSettled(ctx, sid, 'before-loop');
  if (!current.settled) return;
  const signer = harnessSigner(`${ctx.seed}/${sid}`);
  const organization = `S36${randomBytes(3).toString('hex')}`;
  await ctx.run.event('scenario.start', { cycles, leader: current.leader.id, mode, scenarioId: sid });
  if (!(await registerAll(ctx, sid, [signer]))) return;
  const first = [];
  for (let index = 0; index < before; index += 1) {
    first.push(await runOp(ctx, { client: 'a', kind: 'write', label: `before-${index}`, message: `oak harness ${sid} before ${index} ${ctx.run.id}`, organization, signer }));
  }
  ctx.run.assert({
    assertionId: 'before.committed', evidence: 'ledger.ndjson', expected: `${before} writes COMMITTED before the first failover`,
    observed: outcomeCounts(first), scenarioId: sid, status: before === 0 ? STATUS.PASS : allCommittedStatus(first),
  });

  const records = [];
  for (let cycle = 1; cycle <= cycles; cycle += 1) {
    const csid = `${sid}.c${cycle}`;
    const old = current.leader.id;
    const survivors = all.filter((id) => id !== old);
    const record = { cycle, mode, oldLeader: old };
    records.push(record);
    const stoppedAt = Date.now();
    if (!(await injectStop(ctx, csid, old, mode))) break;
    const election = await gateSettled(ctx, csid, 'new-leader', { deadlineMs: ctx.electionMs, members: survivors });
    record.failoverMs = election.settled ? Date.now() - stoppedAt : null;
    record.newLeader = election.leader?.id ?? null;
    ctx.run.assert({
      assertionId: 'one-leader-after-stop', evidence: 'timeline.ndjson', expected: `exactly one new LEADER among members ${survivors.join(',')} within ${ctx.electionMs / 1_000}s of stopping leader ${old}`,
      observed: election.settled ? `member ${election.leader.id} after ${record.failoverMs}ms` : `none: ${election.last}`, scenarioId: csid,
      status: pass(election.settled && election.leader.id !== old),
    });
    const writes = [];
    if (election.settled) {
      for (let index = 0; index < perCycle; index += 1) {
        writes.push(await runOp(ctx, { client: 'a', kind: 'write', label: `c${cycle}-${index}`, message: `oak harness ${csid} ${index} ${ctx.run.id}`, organization, signer }));
      }
      ctx.run.assert({
        assertionId: 'writes.committed', evidence: 'ledger.ndjson', expected: `${perCycle} writes COMMITTED through the new leader`,
        observed: outcomeCounts(writes), scenarioId: csid, status: perCycle === 0 ? STATUS.PASS : allCommittedStatus(writes),
      });
    }
    const restartedAt = Date.now();
    await restartMember(ctx, csid, old);
    const settled = await gateSettled(ctx, csid, 'after-rejoin', { deadlineMs: ctx.recoveryMs });
    record.settleMs = settled.settled ? Date.now() - restartedAt : null;
    record.leaderAfter = settled.leader?.id ?? null;
    ctx.run.assert({
      assertionId: 'old-leader-follows', expected: `restarted member ${old} rejoins as a FOLLOWER`, kind: 'diagnostic',
      observed: settled.settled ? `leader is member ${settled.leader.id}` : 'not settled', scenarioId: csid, status: settled.settled ? pass(settled.leader.id !== old) : STATUS.UNKNOWN,
    });
    if (!settled.settled) break;
    current = settled;

    const ingress = await ingressStability(ctx, gapMs);
    record.ingress = ingress.second;
    ctx.run.assert({
      assertionId: 'ingress-stable', evidence: `failover/${sid}-cycles.json`, expected: `every member's internal ingress client: no reconnect in progress, same session and connect time across ${gapMs / 1_000}s (no session leak or reconnect loop)`,
      observed: ingress.problems.length ? brief(ingress.problems) : 'stable on every member', scenarioId: csid, status: pass(ingress.problems.length === 0),
    });
    const result = await reconcileNow(ctx, ctx.convergenceMs);
    record.history = result.verdict;
    const failing = Object.entries(result.checks).filter(([, check]) => check.kind === 'required' && check.status !== VERDICT.PASS).map(([name, check]) => `${name}: ${check.status}${check.counterexamples[0] ? ` (${check.counterexamples[0].type})` : ''}`);
    ctx.run.assert({
      assertionId: 'reconciled', evidence: `failover/${sid}-cycles.json`, expected: 'every proposal so far terminal; every committed write present exactly once, with its values, on every member; members identical',
      observed: failing.length ? brief(failing) : `${result.stats.committed} committed, history ${result.verdict}`, scenarioId: csid, status: result.verdict,
    });
    if (ctx.history.some((op) => op.outcome === OUTCOME.UNKNOWN)) break;
  }
  await ctx.run.writeJson(`failover/${sid}-cycles.json`, records);
  const times = records.map((record) => record.failoverMs).filter((value) => typeof value === 'number');
  ctx.run.assert({
    assertionId: 'cycles.completed', evidence: `failover/${sid}-cycles.json`, expected: `${cycles} failover cycles completed`,
    observed: `${records.filter((record) => record.history === VERDICT.PASS).length}/${cycles}`, scenarioId: sid,
    status: pass(records.length === cycles && records.every((record) => record.history === VERDICT.PASS)),
  });
  ctx.run.assert({
    assertionId: 'failover-times', evidence: `failover/${sid}-cycles.json`, expected: 'leader replacement times (stop → one agreed new leader)', kind: 'diagnostic',
    observed: times.length ? `${times.join(', ')} ms; p50 ${percentile(times, 50)} max ${Math.max(...times)}` : 'none measured', scenarioId: sid,
    status: times.length === cycles ? STATUS.PASS : STATUS.UNKNOWN,
  });
  const final = await gateSettled(ctx, sid, 'after-loop', { deadlineMs: ctx.recoveryMs });
  if (!final.settled) return;
  const { observation } = await judge(ctx, sid);
  await finishWithDigest(ctx, sid, observation);
}

export const SCENARIOS = Object.freeze({
  'follower-pause': followerPause,
  'warm-failover-loop': warmFailoverLoop,
});
