// Ordering and linearizability scenarios (risk class B), charter §7 phase 2: O2-01 serialized history,
// O2-02 seeded two-client history, O2-03 same-wallet collision, O2-04 immediate post-commit reads.
//
// Each scenario records a history (one entry per proposal: client, wallet, kind, path, invoke and
// terminal times on one monotonic clock, outcome), reads each proposal's appliedAt from the members'
// replicated state, observes every node of the run's namespaces on every member, and hands both to
// the offline checker (history.mjs). Which checks are required and which are diagnostic, and why, is
// written there. Budgets (charter §3.3, §4.1, §7): at most 2 clients, at most 50 operations, and the
// per-scenario budgets of the matrix (O2-03 ≤20, O2-04 ≤10); a campaign that asks for more refuses to
// run before its first request.

import { createHash, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

import { contentRootOf, createdMillis, expectedRecord, recordPath } from '../record.mjs';
import { buildDelete, buildEnvelopeDelete, buildEnvelopeWrite, buildWrite, newProposalId } from '../tx.mjs';
import { envelopeDomain, harnessSigner, OUTCOME, reconcile, registerWallet, SIGNING, submitDelete, submitForm, submitWrite } from './client.mjs';
import { STATUS } from './evidence.mjs';
import { digestGate, gateSettled } from './fault-scenarios.mjs';
import { checkHistory, isCommitted, renderHistoryReport, VERDICT } from './history.mjs';
import { findLeader } from './observe.mjs';
import { readNode } from './oracle.mjs';

const WRITE = '/v1/propose-write';
const DELETE = '/v1/propose-delete';
const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lower = (value) => String(value ?? '').toLowerCase();
const isAccepted = (row) => (row.httpStatus === 200 || row.httpStatus === 202) && Boolean(row.operationId);
const parentOf = (nodePath) => nodePath.slice(0, nodePath.lastIndexOf('/')) || '/';

export const BUDGET = Object.freeze({
  'O2-01': { clients: 1, ops: 50 },
  'O2-02': { clients: 2, ops: 50 },
  'O2-03': { clients: 1, ops: 20 },
  'O2-04': { clients: 1, ops: 10 },
});

function requireBudget(scenarioId, ops) {
  const limit = BUDGET[scenarioId].ops;
  if (!(ops > 0) || ops > limit) throw new Error(`${scenarioId} would issue ${ops} operations; its budget is 1-${limit} (charter §4.1, §7)`);
}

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

// Deterministic PRNG (mulberry32) from any seed text: the same seed gives the same plan.
export function prng(seed) {
  let state = createHash('sha256').update(String(seed)).digest().readUInt32LE(0);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

// ---------------------------------------------------------------------------------------
// Plans (pure)

// O2-01: one client, two namespaces (a, b), a fixed cycle that writes, deletes the oldest and the
// newest live node, and deletes again a node already deleted (a delete of a gone target still commits
// and consumes its id: OPERATION-LIFECYCLE.md "Submission").
const SERIAL_CYCLE = Object.freeze([
  { kind: 'write', scope: 'a' }, { kind: 'write', scope: 'b' }, { kind: 'write', scope: 'a' },
  { kind: 'delete', pick: 'oldest', scope: 'a' }, { kind: 'write', scope: 'b' }, { kind: 'delete', pick: 'newest', scope: 'b' },
  { kind: 'write', scope: 'a' }, { kind: 'delete', pick: 'newest', scope: 'a' }, { kind: 'write', scope: 'b' },
  { kind: 'delete', pick: 'deleted', scope: 'b' },
]);

export function serializedPlan(count) {
  requireBudget('O2-01', count);
  return Array.from({ length: count }, (_, step) => ({ ...SERIAL_CYCLE[step % SERIAL_CYCLE.length], step }));
}

// O2-02: two closed-loop clients, each with its own namespace and both with a shared one (a third
// wallet whose key both hold). Each client starts with a write to its own and to the shared
// namespace; then writes and deletes drawn from the seed, plus one delete of a node in the other
// client's namespace signed with its own wallet (wrong owner: must be refused, charter F1-04).
export function twoClientPlan(seed, opsPerClient, { maxPauseMs = 300 } = {}) {
  requireBudget('O2-02', 2 * opsPerClient);
  const plans = {};
  for (const client of ['a', 'b']) {
    const rand = prng(`${seed}/${client}`);
    const steps = [{ kind: 'write', ns: 'own' }, { kind: 'write', ns: 'shared' }];
    const foreignAt = opsPerClient >= 6 ? 4 + Math.floor(rand() * (opsPerClient - 5)) : -1;
    while (steps.length < opsPerClient) {
      if (steps.length === foreignAt) {
        steps.push({ kind: 'delete', ns: 'foreign', pick: rand() });
        continue;
      }
      const roll = rand();
      const pick = rand();
      if (roll < 0.35) steps.push({ kind: 'write', ns: 'own' });
      else if (roll < 0.6) steps.push({ kind: 'write', ns: 'shared' });
      else if (roll < 0.75) steps.push({ kind: 'delete', ns: 'own', pick });
      else steps.push({ kind: 'delete', ns: 'shared', pick });
    }
    plans[client] = steps.slice(0, opsPerClient).map((step, index) => ({ ...step, pauseMs: Math.floor(rand() * maxPauseMs), step: index }));
  }
  return plans;
}

// ---------------------------------------------------------------------------------------
// History collection

function context(base, params) {
  const t0 = performance.now();
  return {
    ...base,
    clock: () => performance.now() - t0, // full resolution: rounding could make a return equal the next invocation
    convergenceMs: Number(params.convergenceSeconds ?? 60) * 1_000,
    history: [],
    pollMs: Number(params.pollMs ?? 250),
    terminalMs: Number(params.terminalSeconds ?? 90) * 1_000,
  };
}

function expectedValues({ id, message, organization, signer }) {
  return expectedRecord({ message, organization, proposalId: id, wallet: signer.address });
}

// Send one proposal and record it; does not wait for its outcome (settle() does). A transport failure
// (status 0) may or may not have reached the leader, so it is recorded as accepted with outcome UNKNOWN.
async function submitOp(ctx, { client, contentPath, file = null, form, kind, label, leaderUrl, message, organization, signer }) {
  const { http, run, target } = ctx;
  const invokedAt = ctx.clock();
  let row;
  if (form) {
    row = await submitForm(http, target, run, {
      endpoint: kind === 'write' ? WRITE : DELETE, file, form, kind, leaderUrl,
      record: kind === 'write' ? { case: label, message: form.message, organization: form.organization } : { case: label, storagePath: contentPath },
    });
  } else if (kind === 'write') {
    row = await submitWrite(http, target, run, { leaderUrl, message, organization, signer });
  } else {
    row = await submitDelete(http, target, run, { contentPath, leaderUrl, signer });
  }
  const answeredAt = ctx.clock();
  const accepted = isAccepted(row);
  const transport = row.httpStatus === 0;
  const id = lower(row.operationId ?? row.proposalId ?? form?.proposalId);
  const op = {
    accepted: accepted || transport, answeredAt, appliedAt: null, client, errorCode: row.errorCode ?? null, httpStatus: row.httpStatus, id, invokedAt, kind, label,
    leaderAtSubmit: row.leaderAtSubmit ?? null,
    outcome: accepted ? null : (transport ? OUTCOME.UNKNOWN : OUTCOME.REJECTED),
    path: kind === 'write' ? (accepted ? row.storagePath : null) : contentPath,
    returnedAt: accepted ? null : answeredAt,
    values: kind === 'write' ? expectedValues({ id, message: form?.message ?? message, organization: form?.organization ?? organization, signer }) : null,
    wallet: signer.address.toLowerCase(),
  };
  if (!accepted) op.reason = transport ? `transport: ${row.error}` : `refused: http ${row.httpStatus}${row.errorCode ? ` ${row.errorCode}` : ''}`;
  ctx.history.push(op);
  return op;
}

async function settle(ctx, op) {
  if (op.outcome) return op;
  // The leader that accepted the write is the first one asked, so the first poll does not wait out a paused member.
  const leaderHint = ctx.target.nodes.find((node) => node.url === op.leaderAtSubmit) ?? null;
  const verdict = await reconcile(ctx.http, ctx.target, ctx.run, op.id, { deadlineMs: ctx.terminalMs, intervalMs: ctx.pollMs, leaderHint });
  op.returnedAt = ctx.clock();
  op.outcome = verdict.outcome;
  op.commitLeader = verdict.leader ?? null;
  if (verdict.reason) op.reason = verdict.reason;
  return op;
}

const runOp = async (ctx, spec) => settle(ctx, await submitOp(ctx, spec));

// appliedAt (Aeron command timestamp) of each committed proposal, from GET /v1/proposals/{id}/status:
// a member whose queue does not hold the proposal answers from replicated state with appliedAt
// (ProposalQueryHandler.appliedStatus); the accepting leader answers from its queue without it.
async function collectAppliedAt(ctx) {
  const committed = ctx.history.filter(isCommitted);
  return pool(committed, 6, async (op) => {
    const answers = await Promise.all(ctx.target.nodes.map(async (node) => {
      const response = await ctx.http.request(`${node.url}/v1/proposals/${encodeURIComponent(op.id)}/status`);
      const raw = response.status === 200 ? response.json?.appliedAt : null;
      const value = raw === null || raw === undefined || raw === '' || !Number.isFinite(Number(raw)) ? null : Number(raw);
      return { appliedAt: value, answeredFrom: response.json?.answeredFrom ?? null, id: node.id, status: response.status };
    }));
    const values = answers.map((answer) => answer.appliedAt).filter((value) => value !== null);
    op.appliedAt = values.length ? values[0] : null;
    op.appliedAtSource = values.length ? 'status' : null;
    return { agree: new Set(values).size <= 1, answers, id: op.id };
  });
}

// Every node under the scopes on one member: the parent's children, then each child's properties
// (a record's with its bytes folded in: oracle.readNode).
async function observeMember(http, node, scopes) {
  const nodes = {};
  const errors = [];
  for (const scope of scopes) {
    const listing = await http.request(`${node.url}/api/explore?path=${encodeURIComponent(scope)}`);
    if (listing.status === 404) continue;
    if (listing.status !== 200 || !Array.isArray(listing.json?.children)) {
      errors.push(`${scope}: http ${listing.status}${listing.error ? ` (${listing.error})` : ''}`);
      continue;
    }
    for (const name of listing.json.children) {
      const nodePath = `${scope}/${name}`;
      const read = await readNode(http, node.url, nodePath);
      if (read.status === 200) nodes[nodePath] = read.properties;
      else if (read.status !== 404) errors.push(`${nodePath}: http ${read.status}`);
    }
  }
  return { complete: errors.length === 0, errors, id: node.id, nodes };
}

export async function observe(http, target, scopes) {
  return { members: await Promise.all(target.nodes.map((node) => observeMember(http, node, scopes))), scopes };
}

function scopesOf(ops) {
  return [...new Set(ops.filter((op) => op.path).map((op) => parentOf(op.path)))].sort();
}

const RETRYABLE = new Set(['committed-once', 'members-agree', 'model', 'rejected-no-effect', 'unexplained']);

// Collect appliedAt, then observe until the checker passes or the convergence deadline; the last
// observation is judged. Writes history/<scenario>.json and .md, one assertion row per check.
async function judge(ctx, scenarioId) {
  const readings = await collectAppliedAt(ctx);
  const scopes = scopesOf(ctx.history);
  const started = Date.now();
  let observation;
  let result;
  for (;;) {
    observation = await observe(ctx.http, ctx.target, scopes);
    for (const op of ctx.history) {
      if (op.kind !== 'write' || op.appliedAt !== null || !isCommitted(op)) continue;
      const stamp = observation.members.map((member) => createdMillis(member.nodes[op.path])).find((value) => value !== null);
      if (stamp !== undefined) {
        op.appliedAt = stamp;
        op.appliedAtSource = 'node jcr:created';
      }
    }
    result = checkHistory({ observation, ops: ctx.history });
    if (result.verdict === VERDICT.PASS) break;
    const stuck = Object.entries(result.checks).some(([name, check]) => check.kind === 'required' && check.status !== VERDICT.PASS && !RETRYABLE.has(name));
    if (stuck || Date.now() - started > ctx.convergenceMs) break;
    await sleep(Math.min(1_000, Math.max(50, ctx.convergenceMs / 4)));
  }
  const base = `history/${scenarioId}`;
  await ctx.run.writeJson(`${base}.json`, { appliedAtReadings: readings, observation, ops: ctx.history, result });
  await writeFile(`${ctx.run.dir}/${base}.md`, renderHistoryReport(result, { title: `${scenarioId} history check` }));
  for (const [name, check] of Object.entries(result.checks)) {
    const first = check.counterexamples[0];
    ctx.run.assert({
      assertionId: `history.${name}`, evidence: `${base}.md`, expected: check.title, kind: check.kind,
      observed: `${check.summary}${first ? `; ${check.counterexamples.length} counterexample(s), first: ${first.type}${first.member !== undefined ? ` on member ${first.member}` : ''} ${first.path ?? ''} ${brief(first.detail, 160)}` : ''}`,
      scenarioId, status: check.status,
    });
  }
  const disagreeing = readings.filter((reading) => !reading.agree);
  ctx.run.assert({
    assertionId: 'applied-at.agree', evidence: `${base}.json#appliedAtReadings`, expected: 'every member that reports a proposal\'s appliedAt reports the same value (replicated command timestamp)',
    kind: 'diagnostic', observed: `${readings.length - disagreeing.length}/${readings.length} agree; ${ctx.history.filter((op) => op.appliedAtSource === 'status').length} from status, ${ctx.history.filter((op) => op.appliedAtSource === 'node jcr:created').length} from node jcr:created`,
    scenarioId, status: readings.length === 0 ? STATUS.UNKNOWN : pass(disagreeing.length === 0),
  });
  return { observation, result };
}

// The strict export ties the model to the digest: under every scope, the children in each member's
// strict export are exactly the nodes the checker judged on that member.
function exportChildren(tree, nodePath) {
  let node = tree;
  for (const name of nodePath.split('/').filter(Boolean)) {
    node = (node?.children ?? []).find((child) => child.name === name);
    if (!node) return [];
  }
  return (node.children ?? []).map((child) => child.name).sort();
}

function assertExportMatches(ctx, scenarioId, comparison, observation) {
  const results = comparison?.results ?? [];
  const mismatches = [];
  let unknown = results.length === 0;
  for (const member of observation.members) {
    const exported = results.find((result) => result.id === member.id);
    const tree = exported?.ok ? exported.export?.trees?.['/'] : null;
    if (!tree) {
      unknown = true;
      continue;
    }
    for (const scope of observation.scopes) {
      const fromExport = exportChildren(tree, scope);
      const judged = Object.keys(member.nodes).filter((nodePath) => parentOf(nodePath) === scope).map((nodePath) => nodePath.slice(scope.length + 1)).sort();
      if (JSON.stringify(fromExport) !== JSON.stringify(judged)) mismatches.push({ exported: fromExport.length, judged: judged.length, member: member.id, scope });
    }
  }
  ctx.run.assert({
    assertionId: 'model.strict-export', evidence: 'exports/', expected: 'under every namespace, each member\'s strict export holds exactly the nodes the history check judged',
    observed: unknown ? 'a strict export is missing' : (mismatches.length ? brief(mismatches) : `${observation.scopes.length} namespaces match on ${observation.members.length} members`),
    scenarioId, status: unknown ? STATUS.UNKNOWN : pass(mismatches.length === 0),
  });
}

async function registerAll(ctx, scenarioId, signers) {
  let ok = true;
  for (const signer of signers) {
    const registration = await registerWallet(ctx.http, ctx.target, ctx.run, signer);
    const good = registration.httpStatus >= 200 && registration.httpStatus < 300;
    ok &&= good;
    ctx.run.assert({
      assertionId: `wallet-registered.${signer.address.slice(2, 8)}`, evidence: 'ledger.ndjson', expected: 'register-client 2xx on every member',
      observed: `http ${registration.httpStatus}${registration.error ? ` (${registration.error})` : ''}`, scenarioId,
      status: registration.httpStatus === 0 ? STATUS.UNKNOWN : pass(good),
    });
  }
  return ok;
}

function outcomeCounts(ops) {
  return [...Object.values(OUTCOME), 'refused'].map((outcome) => `${outcome}=${ops.filter((op) => (outcome === 'refused' ? op.accepted === false : op.accepted !== false && op.outcome === outcome)).length}`).join(' ');
}

function allCommittedStatus(ops) {
  if (ops.length === 0) return STATUS.UNKNOWN;
  if (ops.some((op) => op.accepted !== false && op.outcome === OUTCOME.UNKNOWN)) return STATUS.UNKNOWN;
  return pass(ops.every(isCommitted));
}

async function finishWithDigest(ctx, scenarioId, observation) {
  const comparison = await digestGate(ctx, scenarioId, 'final');
  if (comparison) assertExportMatches(ctx, scenarioId, comparison, observation);
}

// ---------------------------------------------------------------------------------------
// O2-01 serialized history: one client, every operation awaited to its terminal outcome.

export async function serializedHistory(base, params) {
  const scenarioId = 'O2-01';
  const plan = serializedPlan(Number(params.ops ?? 30));
  const ctx = context(base, params);
  const pre = await gateSettled(ctx, scenarioId, 'before');
  if (!pre.settled) return;
  const signer = harnessSigner(`${ctx.seed}/O2-01`);
  const orgs = { a: `O2a${randomBytes(3).toString('hex')}`, b: `O2b${randomBytes(3).toString('hex')}` };
  await ctx.run.event('scenario.start', { ops: plan.length, scenarioId, signing: ctx.target.signing });
  if (!(await registerAll(ctx, scenarioId, [signer]))) return;

  const live = { a: [], b: [] };
  const deleted = { a: [], b: [] };
  for (const step of plan) {
    let spec = step;
    let contentPath = null;
    if (step.kind === 'delete') {
      contentPath = step.pick === 'oldest' ? live[step.scope][0] : (step.pick === 'newest' ? live[step.scope].at(-1) : (deleted[step.scope].at(-1) ?? live[step.scope][0]));
      if (!contentPath) spec = { ...step, converted: 'no target yet', kind: 'write' };
    }
    const label = `s${step.step}-${spec.kind}-${step.scope}${spec.converted ? '-converted' : ''}`;
    const op = spec.kind === 'write'
      ? await runOp(ctx, { client: 'a', kind: 'write', label, message: `oak harness O2-01 ${label} ${ctx.run.id}`, organization: orgs[step.scope], signer })
      : await runOp(ctx, { client: 'a', contentPath, kind: 'delete', label, signer });
    if (!isCommitted(op)) continue;
    if (op.kind === 'write') live[step.scope].push(op.path);
    else if (live[step.scope].includes(contentPath)) {
      live[step.scope] = live[step.scope].filter((entry) => entry !== contentPath);
      deleted[step.scope].push(contentPath);
    }
  }
  ctx.run.assert({
    assertionId: 'all-committed', evidence: 'ledger.ndjson', expected: `all ${plan.length} serialized operations COMMITTED (a delete of a gone target commits too)`,
    observed: outcomeCounts(ctx.history), scenarioId, status: allCommittedStatus(ctx.history),
  });
  const { observation } = await judge(ctx, scenarioId);
  await finishWithDigest(ctx, scenarioId, observation);
}

// ---------------------------------------------------------------------------------------
// O2-02 seeded two-client history.

export async function seededTwoClients(base, params) {
  const scenarioId = 'O2-02';
  const historySeed = String(params.historySeed ?? 'o2-02');
  const plans = twoClientPlan(historySeed, Number(params.opsPerClient ?? 24), { maxPauseMs: Number(params.maxPauseMs ?? 300) });
  const ctx = context(base, params);
  const pre = await gateSettled(ctx, scenarioId, 'before');
  if (!pre.settled) return;
  const signers = { a: harnessSigner(`${ctx.seed}/O2-02/a`), b: harnessSigner(`${ctx.seed}/O2-02/b`), shared: harnessSigner(`${ctx.seed}/O2-02/shared`) };
  const tag = randomBytes(3).toString('hex');
  const orgs = { a: `O2a${tag}`, b: `O2b${tag}`, shared: `O2s${tag}` };
  await ctx.run.event('scenario.start', { historySeed, plans, scenarioId, signing: ctx.target.signing });
  await ctx.run.writeJson(`history/${scenarioId}-plan.json`, { historySeed, plans });
  if (!(await registerAll(ctx, scenarioId, [signers.a, signers.b, signers.shared]))) return;

  // Paths whose write was accepted, per namespace; a delete picks an untargeted one when it can.
  const known = { a: [], b: [], shared: [] };
  const targeted = new Set();
  const other = { a: 'b', b: 'a' };
  const resolve = (client, step) => {
    const ns = step.ns === 'own' ? client : (step.ns === 'shared' ? 'shared' : other[client]);
    const fresh = known[ns].filter((entry) => !targeted.has(entry));
    const pickFrom = fresh.length ? fresh : known[ns];
    if (pickFrom.length === 0) return null;
    const contentPath = pickFrom[Math.min(pickFrom.length - 1, Math.floor(step.pick * pickFrom.length))];
    targeted.add(contentPath);
    return contentPath;
  };

  const loop = async (client) => {
    for (const planned of plans[client]) {
      if (planned.pauseMs > 0) await sleep(planned.pauseMs);
      let step = planned;
      let contentPath = null;
      if (step.kind === 'delete') {
        contentPath = resolve(client, step);
        if (!contentPath) step = { ...step, converted: 'no target yet', kind: 'write', ns: step.ns === 'foreign' ? 'own' : step.ns };
      }
      const ns = step.ns === 'own' ? client : (step.ns === 'shared' ? 'shared' : other[client]);
      const signer = step.ns === 'shared' ? signers.shared : signers[client];
      const label = `${client}${step.step}-${step.kind}-${step.ns}${step.converted ? '-converted' : ''}`;
      const op = step.kind === 'write'
        ? await submitOp(ctx, { client, kind: 'write', label, message: `oak harness O2-02 ${label} ${ctx.run.id}`, organization: orgs[ns], signer })
        : await submitOp(ctx, { client, contentPath, kind: 'delete', label, signer });
      op.ns = step.ns;
      if (op.kind === 'write' && op.path) known[ns].push(op.path);
      await settle(ctx, op);
    }
  };
  await Promise.all([loop('a'), loop('b')]);

  const foreign = ctx.history.filter((op) => op.ns === 'foreign');
  const regular = ctx.history.filter((op) => op.ns !== 'foreign');
  ctx.run.assert({
    assertionId: 'own-and-shared-committed', evidence: 'ledger.ndjson', expected: `every write and delete of the two clients in their own and the shared namespace COMMITTED (${regular.length})`,
    observed: outcomeCounts(regular), scenarioId, status: allCommittedStatus(regular),
  });
  ctx.run.assert({
    assertionId: 'foreign-delete-refused', evidence: 'ledger.ndjson',
    expected: 'a delete of the other client\'s node signed with the wrong wallet is refused (4xx) or REJECTED, never COMMITTED (charter F1-04 wrong owner)',
    observed: foreign.length ? foreign.map((op) => `${op.label}: ${op.accepted === false ? `http ${op.httpStatus}${op.errorCode ? ` ${op.errorCode}` : ''}` : op.outcome}`).join('; ') : 'none issued (no target at its step)',
    scenarioId,
    status: foreign.length === 0 ? STATUS.UNKNOWN
      : (foreign.some((op) => op.outcome === OUTCOME.UNKNOWN) ? STATUS.UNKNOWN
        : pass(foreign.every((op) => (op.accepted === false && op.httpStatus >= 400 && op.httpStatus < 500) || op.outcome === OUTCOME.REJECTED))),
  });
  let overlaps = 0;
  const as = ctx.history.filter((op) => op.client === 'a');
  const bs = ctx.history.filter((op) => op.client === 'b');
  for (const a of as) for (const b of bs) if (a.invokedAt < b.returnedAt && b.invokedAt < a.returnedAt) overlaps += 1;
  ctx.run.assert({
    assertionId: 'interleaving', evidence: `history/${scenarioId}.json`, expected: 'the two clients\' operations overlap in time (the history is concurrent, not two serial runs)',
    kind: 'diagnostic', observed: `${overlaps} overlapping cross-client pairs of ${as.length}×${bs.length}`, scenarioId, status: pass(overlaps > 0),
  });
  const { observation } = await judge(ctx, scenarioId);
  await finishWithDigest(ctx, scenarioId, observation);
}

// ---------------------------------------------------------------------------------------
// O2-03 same-wallet collision.

export async function sameWalletCollision(base, params) {
  const scenarioId = 'O2-03';
  const burst = Number(params.burst ?? 6);
  const sameTargetDeletes = Number(params.sameTargetDeletes ?? 3);
  const races = Number(params.races ?? 2);
  requireBudget(scenarioId, 1 + burst + sameTargetDeletes + 2 * races);
  const ctx = context(base, params);
  const { http, run, target } = ctx;
  const pre = await gateSettled(ctx, scenarioId, 'before');
  if (!pre.settled) return;
  const signer = harnessSigner(`${ctx.seed}/O2-03`);
  const key = signer.privateKey;
  const organization = `O2c${randomBytes(3).toString('hex')}`;
  const envelope = target.signing === SIGNING.ENVELOPE;
  await run.event('scenario.start', { burst, races, sameTargetDeletes, scenarioId, signing: target.signing });
  if (!(await registerAll(ctx, scenarioId, [signer]))) return;
  const domain = envelope ? await envelopeDomain(http, target, run) : null;
  const writeForm = (message, createdAt) => (envelope
    ? buildEnvelopeWrite({ createdAt, domain, key, message, organization })
    : buildWrite({ key, message, organization, proposalId: newProposalId() }));
  const deleteForm = (contentPath) => (envelope ? buildEnvelopeDelete({ contentPath, domain, key }) : buildDelete({ contentPath, key, proposalId: newProposalId() }));

  // Setup: the node the same-target deletes remove; it also names the namespace's content root
  // (<content root>/<collection>/<name>).
  const setup = await runOp(ctx, { client: 'a', kind: 'write', label: 'setup', message: `oak harness O2-03 setup ${run.id}`, organization, signer });
  run.assert({
    assertionId: 'setup.committed', evidence: 'ledger.ndjson', expected: 'the setup write COMMITTED',
    observed: `${setup.accepted === false ? `refused http ${setup.httpStatus}` : setup.outcome} ${setup.path ?? ''}`, scenarioId,
    status: setup.outcome === OUTCOME.UNKNOWN ? STATUS.UNKNOWN : pass(isCommitted(setup)),
  });
  if (!isCommitted(setup)) return;
  const contentRoot = contentRootOf(setup.path);

  // Burst: closely timed writes, same wallet, organization and content type, all at once to one
  // leader; envelope writes even share createdAt, so their derived names differ only by the id prefix.
  const leader = await findLeader(http, target);
  const createdAt = Date.now();
  const burstForms = Array.from({ length: burst }, (_, index) => writeForm(`oak harness O2-03 burst ${index} ${run.id}`, createdAt));
  const burstOps = await Promise.all(burstForms.map((form, index) => submitOp(ctx, { client: 'a', form, kind: 'write', label: `burst-${index}`, leaderUrl: leader?.url, signer })));
  await pool(burstOps, burst, (op) => settle(ctx, op));
  run.assert({
    assertionId: 'burst.committed', evidence: 'ledger.ndjson', expected: `all ${burst} closely timed writes COMMITTED`,
    observed: outcomeCounts(burstOps), scenarioId, status: allCommittedStatus(burstOps),
  });
  const burstPaths = burstOps.filter((op) => op.path).map((op) => op.path);
  run.assert({
    assertionId: 'burst.distinct-paths', evidence: 'ledger.ndjson', expected: 'every accepted burst write was given its own path (no collision)',
    observed: `${new Set(burstPaths).size} distinct of ${burstPaths.length}`, scenarioId, status: burstPaths.length === 0 ? STATUS.UNKNOWN : pass(new Set(burstPaths).size === burstPaths.length),
  });
  if (envelope) {
    const derived = burstOps.filter((op) => op.path && op.path === recordPath(contentRoot, { contentType: 'page', millis: createdAt, proposalId: op.id }));
    run.assert({
      assertionId: 'burst.derived-paths', expected: `each envelope burst write is stored at <content root>/page/page-${createdAt}-<id prefix>`, kind: 'diagnostic',
      observed: `${derived.length}/${burstPaths.length}`, scenarioId, status: pass(derived.length === burstPaths.length),
    });
  }

  // Same-target deletes: several distinct delete proposals of one node at once.
  const deleteOps = await Promise.all(Array.from({ length: sameTargetDeletes }, (_, index) => submitOp(ctx, {
    client: 'a', contentPath: setup.path, form: deleteForm(setup.path), kind: 'delete', label: `same-target-delete-${index}`, leaderUrl: leader?.url, signer,
  })));
  await pool(deleteOps, sameTargetDeletes, (op) => settle(ctx, op));
  run.assert({
    assertionId: 'same-target-deletes.committed', evidence: 'ledger.ndjson',
    expected: `all ${sameTargetDeletes} deletes of one node COMMITTED (a delete whose target is already gone still commits: OPERATION-LIFECYCLE.md)`,
    observed: outcomeCounts(deleteOps), scenarioId, status: allCommittedStatus(deleteOps),
  });

  // Write/delete races on one path. Envelope: the write's path is derived from signed fields, so the
  // delete of that path is built first and both are sent at once (in either order). Legacy: the path
  // is the leader's, so the delete is sent the moment the write's 202 names it, still in flight.
  const raceRows = [];
  for (let race = 0; race < races; race += 1) {
    const message = `oak harness O2-03 race ${race} ${run.id}`;
    let writeOp;
    let deleteOp;
    if (envelope) {
      const stamp = Date.now();
      const form = writeForm(message, stamp);
      const nodePath = recordPath(contentRoot, { contentType: 'page', millis: stamp, proposalId: form.proposalId });
      const sendWrite = () => submitOp(ctx, { client: 'a', form, kind: 'write', label: `race-${race}-write`, leaderUrl: leader?.url, signer });
      const sendDelete = () => submitOp(ctx, { client: 'a', contentPath: nodePath, form: deleteForm(nodePath), kind: 'delete', label: `race-${race}-delete`, leaderUrl: leader?.url, signer });
      [writeOp, deleteOp] = race % 2 === 0
        ? await Promise.all([sendWrite(), sendDelete()])
        : await Promise.all([sendDelete(), sendWrite()]).then(([d, w]) => [w, d]);
    } else {
      writeOp = await submitOp(ctx, { client: 'a', form: writeForm(message), kind: 'write', label: `race-${race}-write`, leaderUrl: leader?.url, signer });
      deleteOp = writeOp.path
        ? await submitOp(ctx, { client: 'a', contentPath: writeOp.path, form: deleteForm(writeOp.path), kind: 'delete', label: `race-${race}-delete`, leaderUrl: leader?.url, signer })
        : null;
    }
    await Promise.all([settle(ctx, writeOp), deleteOp ? settle(ctx, deleteOp) : null]);
    raceRows.push({ deleteOp, race, writeOp });
  }

  const { observation, result } = await judge(ctx, scenarioId);
  for (const { deleteOp, race, writeOp } of raceRows) {
    const nodePath = writeOp.path ?? deleteOp?.path;
    const entry = nodePath ? result.model[nodePath] : null;
    const states = observation.members.map((member) => (member.nodes[nodePath] ? 'present' : 'absent'));
    const agreed = new Set(states).size === 1;
    const admitted = Boolean(entry) && agreed && entry.allowed.includes(states[0]);
    run.assert({
      assertionId: `race-${race}.serial`, evidence: `history/${scenarioId}.md`,
      expected: `the raced path ends in a state a serial order of the committed write and delete admits (${entry ? entry.allowed.join(' or ') : 'model missing'}), the same on every member`,
      observed: `${nodePath ?? 'no path'}: ${states.join(',')}; write ${writeOp.outcome ?? 'refused'}, delete ${deleteOp?.outcome ?? 'not sent'}`,
      scenarioId, status: !entry || [writeOp, deleteOp].some((op) => op && op.outcome === OUTCOME.UNKNOWN) ? STATUS.UNKNOWN : pass(admitted),
    });
    const timed = deleteOp && typeof writeOp.appliedAt === 'number' && typeof deleteOp.appliedAt === 'number' && writeOp.appliedAt !== deleteOp.appliedAt;
    const order = timed ? (writeOp.appliedAt < deleteOp.appliedAt ? 'write then delete' : 'delete then write') : 'appliedAt tied or missing';
    run.assert({
      assertionId: `race-${race}.order`, evidence: `history/${scenarioId}.json`, expected: 'the final state matches the order appliedAt shows (absent after write then delete, present after delete then write)',
      kind: 'diagnostic', observed: `${order}; final ${states[0]}`, scenarioId,
      status: timed ? pass((states[0] === 'absent') === (writeOp.appliedAt < deleteOp.appliedAt)) : STATUS.UNKNOWN,
    });
  }
  await finishWithDigest(ctx, scenarioId, observation);
}

// ---------------------------------------------------------------------------------------
// O2-04 immediate post-commit reads.
//
// Read contract checked: right after the leader reports COMMITTED, a read from that leader shows the
// change (read-your-commit; `leaderReadYourCommit` makes it required or diagnostic). Followers are only
// promised the change eventually: COMMITTED means a majority applied and flushed, not every member
// (OPERATION-LIFECYCLE.md). Each follower's window from the observed commit to its first current read
// is measured up to the convergence deadline and must stay within `followerBoundSeconds` (default 5 s:
// a healthy follower applies the same Aeron log within milliseconds on one host, so 5 s is generous
// headroom over that and over the 1 s polling elsewhere in the harness, yet 12x tighter than the
// charter's 60 s convergence deadline, so a follower that silently falls behind is caught).

function currentOn(read, want, values) {
  if (want === 'absent') return read.status === 404;
  if (read.status !== 200) return false;
  const props = read.json?.properties ?? {};
  return Object.entries(values ?? {}).every(([name, value]) => (name === 'oak:proposalId' ? lower(props[name]) === lower(value) : props[name] === value));
}

async function measure(ctx, op, want, { boundMs, intervalMs, maxMs }) {
  const t0 = op.returnedAt;
  const leaderUrl = op.commitLeader ?? (await findLeader(ctx.http, ctx.target))?.url ?? null;
  const members = await Promise.all(ctx.target.nodes.map(async (node) => {
    const reads = [];
    let visibleAfterMs = null;
    for (;;) {
      const sentAt = ctx.clock() - t0;
      const response = await ctx.http.request(`${node.url}/api/explore?path=${encodeURIComponent(op.path)}`);
      const ok = currentOn(response, want, op.values);
      reads.push({ at: Math.round(sentAt), ok, status: response.status });
      if (ok) {
        visibleAfterMs = Math.max(0, Math.round(sentAt));
        break;
      }
      if (ctx.clock() - t0 > maxMs) break;
      await sleep(intervalMs);
    }
    return {
      first: reads[0], id: node.id, reads: reads.length, role: node.url === leaderUrl ? 'leader' : 'follower', visibleAfterMs,
      withinBound: visibleAfterMs !== null && visibleAfterMs <= boundMs,
    };
  }));
  return { label: op.label, leaderUrl, members, path: op.path, proposalId: op.id, want };
}

export async function immediatePostCommitReads(base, params) {
  const scenarioId = 'O2-04';
  const writes = Number(params.writes ?? 4);
  const deletes = Math.min(Number(params.deletes ?? 2), writes);
  requireBudget(scenarioId, writes + deletes);
  const ctx = context({ ...base }, { pollMs: 100, ...params });
  const boundMs = Number(params.followerBoundSeconds ?? 5) * 1_000;
  const intervalMs = Number(params.readIntervalMs ?? 50);
  const leaderKind = String(params.leaderReadYourCommit ?? 'required') === 'diagnostic' ? 'diagnostic' : 'required';
  const pre = await gateSettled(ctx, scenarioId, 'before');
  if (!pre.settled) return;
  const signer = harnessSigner(`${ctx.seed}/O2-04`);
  const organization = `O2r${randomBytes(3).toString('hex')}`;
  await ctx.run.event('scenario.start', { boundMs, deletes, intervalMs, leaderKind, scenarioId, writes });
  if (!(await registerAll(ctx, scenarioId, [signer]))) return;

  const windows = [];
  const written = [];
  const opts = { boundMs, intervalMs, maxMs: Math.max(ctx.convergenceMs, boundMs) };
  for (let index = 0; index < writes; index += 1) {
    const op = await runOp(ctx, { client: 'a', kind: 'write', label: `write-${index}`, message: `oak harness O2-04 write ${index} ${ctx.run.id}`, organization, signer });
    if (!isCommitted(op)) continue;
    written.push(op);
    windows.push(await measure(ctx, op, 'present', opts));
  }
  for (let index = 0; index < deletes && index < written.length; index += 1) {
    const op = await runOp(ctx, { client: 'a', contentPath: written[index].path, kind: 'delete', label: `delete-${index}`, signer });
    if (!isCommitted(op)) continue;
    windows.push(await measure(ctx, op, 'absent', opts));
  }
  await ctx.run.writeJson(`reads/${scenarioId}-windows.json`, { boundMs, intervalMs, windows });

  const planned = writes + Math.min(deletes, written.length);
  ctx.run.assert({
    assertionId: 'all-committed', evidence: 'ledger.ndjson', expected: `all ${planned} operations COMMITTED`,
    observed: outcomeCounts(ctx.history), scenarioId, status: ctx.history.length < planned ? STATUS.FAIL : allCommittedStatus(ctx.history),
  });
  const leaderReads = windows.map((window) => ({ label: window.label, leader: window.members.find((member) => member.role === 'leader') }));
  const stale = leaderReads.filter(({ leader }) => !leader?.first?.ok);
  ctx.run.assert({
    assertionId: 'leader.read-your-commit', evidence: `reads/${scenarioId}-windows.json`,
    expected: 'the first read from the leader that reported COMMITTED, sent at once, shows the change (node with its values, or 404 after a delete)',
    kind: leaderKind,
    observed: windows.length === 0 ? 'no committed operation to read' : `${leaderReads.length - stale.length}/${leaderReads.length} current on the first read${stale.length ? `; stale: ${stale.map(({ label, leader }) => `${label} (http ${leader?.first?.status ?? '?'}, current after ${leader?.visibleAfterMs ?? 'never'} ms)`).join(', ')}` : ''}`,
    scenarioId, status: windows.length === 0 ? STATUS.UNKNOWN : pass(stale.length === 0),
  });
  const followers = windows.flatMap((window) => window.members.filter((member) => member.role === 'follower').map((member) => ({ ...member, label: window.label })));
  const late = followers.filter((member) => !member.withinBound);
  const maxWindow = followers.reduce((max, member) => Math.max(max, member.visibleAfterMs ?? Infinity), 0);
  ctx.run.assert({
    assertionId: 'followers.within-bound', evidence: `reads/${scenarioId}-windows.json`,
    expected: `every follower shows each committed change within ${boundMs / 1_000}s of the observed COMMITTED (followerBoundSeconds)`,
    observed: followers.length === 0 ? 'no follower reads' : `${followers.length - late.length}/${followers.length} within bound; max window ${Number.isFinite(maxWindow) ? `${maxWindow} ms` : 'never current'}${late.length ? `; late: ${late.map((member) => `${member.label} member ${member.id} ${member.visibleAfterMs ?? 'never'}`).join(', ')}` : ''}`,
    scenarioId, status: followers.length === 0 ? STATUS.UNKNOWN : pass(late.length === 0),
  });
  const immediate = followers.filter((member) => member.first?.ok).length;
  const sorted = followers.map((member) => member.visibleAfterMs).filter((value) => value !== null).sort((a, b) => a - b);
  const quantile = (q) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);
  ctx.run.assert({
    assertionId: 'followers.staleness', evidence: `reads/${scenarioId}-windows.json`, expected: 'follower staleness windows measured and reported (not hidden)',
    kind: 'diagnostic', observed: `${immediate}/${followers.length} current on the first read; window p50 ${quantile(0.5) ?? '?'} ms, p95 ${quantile(0.95) ?? '?'} ms, max ${sorted.at(-1) ?? '?'} ms`,
    scenarioId, status: followers.length === 0 ? STATUS.UNKNOWN : STATUS.PASS,
  });
  await judge(ctx, scenarioId);
}

export const SCENARIOS = Object.freeze({
  'immediate-post-commit-reads': immediatePostCommitReads,
  'same-wallet-collision': sameWalletCollision,
  'seeded-two-clients': seededTwoClients,
  'serialized-history': serializedHistory,
});

// History collection and judging, shared with the destructive (class D) scenarios.
export { allCommittedStatus, context as historyContext, finishWithDigest, judge, outcomeCounts, registerAll, runOp, settle, submitOp };
