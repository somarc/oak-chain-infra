// Signed admission (class B), charter F1-04 "rejections, no mutation", for a cluster whose
// admission policy is `required` (design w3-signed-envelope §2.1-2.4, §2.8):
//
//   F1-04g  one valid envelope write commits, lands at the path derived from signed fields and
//           converges (it is also the "captured" envelope the replays below reuse);
//   F1-04a  a legacy EIP-191 write is refused: 400 envelope_required;
//   F1-04b  the captured envelope replayed under another proposalId: 400 proposal_id_mismatch;
//   F1-04c  a fresh envelope sent with a swapped binary (same size, other bytes) is refused;
//   F1-04d  a fresh envelope with a tampered message is refused;
//   F1-04e  an envelope whose signed deadline has passed is refused;
//   F1-04f  the exact accepted envelope resent is refused as a duplicate;
//   F1-04g  one envelope delete of the written node commits and the members converge.
//
// No mutation: the strict state digest after the refusals equals the one before them, and no
// refused proposalId ever reaches COMMITTED. Codes the design names are required; codes it leaves
// open are recorded as diagnostics, and only "refused with a 4xx" is required for them.
//
// The positive write runs first on purpose: on a validator that refuses every envelope, the
// refusals would pass while proving nothing.

import { randomBytes } from 'node:crypto';

import { expectedRecord, recordPath } from '../record.mjs';
import { buildEnvelopeDelete, buildEnvelopeWrite, buildWrite, newProposalId } from '../tx.mjs';
import {
  envelopeDomain, harnessSigner, OUTCOME, reconcile, registerOnMember, registerWallet, signedWriteForm, submitDelete, submitForm, submitWrite,
} from './client.mjs';
import { STATUS } from './evidence.mjs';
import {
  assertFidelity, context, copiesOf, digestGate, gateSettled, injectStop, restartMember, waitVisible,
} from './fault-scenarios.mjs';
import { findLeader } from './observe.mjs';
import { compareAcrossNodes, compareExpected, waitAbsentEverywhere, waitPresentEverywhere } from './oracle.mjs';

const WRITE = '/v1/propose-write';
const DELETE = '/v1/propose-delete';
const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isAccepted = (row) => (row.httpStatus === 200 || row.httpStatus === 202) && Boolean(row.operationId);

function brief(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

// The admission policy as the validator reports it on /v1/config (config.v1), if it does.
function admissionPolicy(config) {
  for (const pid of config?.pids ?? []) {
    const attribute = (pid.attributes ?? []).find((entry) => /^admission[._]?envelope$/i.test(String(entry.id)));
    if (attribute) return { pid: pid.pid, value: attribute.value };
  }
  return null;
}

const answer = (row) => `http ${row.httpStatus}${row.errorCode ? ` code ${row.errorCode}` : ''}${row.error ? ` (${row.error})` : ''}`;
const names = (row, code) => row.errorCode === code || String(row.body ?? '').includes(`"${code}"`);

function digestOf(comparison) {
  return comparison && !comparison.unknown.length && comparison.equal ? Object.values(comparison.digests)[0] : null;
}

export async function admissionEnvelope(base, params) {
  const ctx = { ...base, convergenceMs: Number(params.convergenceSeconds ?? 60) * 1_000, terminalMs: Number(params.terminalSeconds ?? 90) * 1_000 };
  const { http, run, target } = ctx;
  const pre = await gateSettled(ctx, 'F1-04', 'before');
  if (!pre.settled) return;

  // Preconditions: the cluster publishes its domain; the policy, when reported, is `required`.
  let domain = null;
  let domainError = null;
  try {
    domain = await envelopeDomain(http, target, run);
  } catch (error) {
    domainError = error instanceof Error ? error.message : String(error);
  }
  run.assert({
    assertionId: 'domain.published', evidence: 'timeline.ndjson', expected: 'GET /v1/blockchain/config publishes envelopeDomain {name "Oak Chain", version "1", salt bytes32}',
    observed: domain ? `${domain.name} v${domain.version} chainId ${domain.chainId ?? 'absent'} salt ${String(domain.salt).slice(0, 12)}…` : domainError,
    scenarioId: 'F1-04', status: domain ? pass(domain.name === 'Oak Chain' && domain.version === '1' && Boolean(domain.salt)) : STATUS.FAIL,
  });
  if (!domain) return;
  run.assert({
    assertionId: 'domain.mock-shape', expected: 'a mock cluster\'s domain has no chainId (design §2.2)', kind: 'diagnostic',
    observed: `chainId ${domain.chainId ?? 'absent'}`, scenarioId: 'F1-04', status: pass(domain.chainId === undefined),
  });
  const config = await http.request(`${pre.leader.url}/v1/config`);
  const policy = config.status === 200 ? admissionPolicy(config.json) : null;
  run.assert({
    assertionId: 'policy.required', expected: 'the leader reports admission.envelope = required (/v1/config)', kind: 'diagnostic',
    note: 'F1-04a decides the policy by behaviour; this row only records what the configuration says',
    observed: policy ? `${policy.value} (${policy.pid})` : `not reported (http ${config.status})`, scenarioId: 'F1-04',
    status: policy ? pass(String(policy.value).toLowerCase() === 'required') : STATUS.UNKNOWN,
  });

  const signer = harnessSigner(`${ctx.seed}/F1-04`);
  const key = signer.privateKey;
  const organization = `Harness${randomBytes(3).toString('hex')}`;
  const registration = await registerWallet(http, target, run, signer);
  run.assert({
    assertionId: 'wallet-registered', evidence: 'ledger.ndjson', expected: 'register-client 2xx on every member',
    observed: `http ${registration.httpStatus}`, scenarioId: 'F1-04', status: registration.httpStatus === 0 ? STATUS.UNKNOWN : pass(registration.httpStatus >= 200 && registration.httpStatus < 300),
  });

  // F1-04g (write): one valid envelope, the one the replays capture.
  const message = `oak harness F1-04g ${run.id} ünïcødé ✓ "q"`;
  const captured = buildEnvelopeWrite({ domain, key, message, organization });
  const written = await submitForm(http, target, run, { endpoint: WRITE, form: captured, kind: 'write', record: { case: 'g-write', message, organization } });
  run.assert({
    assertionId: 'write.accepted', evidence: 'ledger.ndjson', expected: 'HTTP 202 with operationId and storagePath',
    observed: `${answer(written)} op=${written.operationId ?? '-'} path=${written.storagePath ?? '-'}`, scenarioId: 'F1-04g',
    status: written.httpStatus === 0 ? STATUS.UNKNOWN : pass(isAccepted(written) && Boolean(written.storagePath)),
  });
  if (!isAccepted(written) || !written.storagePath) return;
  run.assert({
    assertionId: 'write.proposal-id-is-digest', evidence: 'ledger.ndjson', expected: `operationId equals the envelope digest ${captured.proposalId.slice(0, 12)}…`,
    observed: String(written.operationId), scenarioId: 'F1-04g', status: pass(String(written.operationId).toLowerCase() === captured.proposalId),
  });
  const writeVerdict = await reconcile(http, target, run, written.operationId, { deadlineMs: ctx.terminalMs });
  run.assert({
    assertionId: 'write.terminal', evidence: 'timeline.ndjson', expected: `COMMITTED within ${ctx.terminalMs / 1_000}s`,
    observed: `${writeVerdict.outcome}${writeVerdict.reason ? ` (${writeVerdict.reason})` : ''} after ${writeVerdict.elapsedMs}ms`, scenarioId: 'F1-04g',
    status: writeVerdict.outcome === OUTCOME.UNKNOWN ? STATUS.UNKNOWN : pass(writeVerdict.outcome === OUTCOME.COMMITTED),
  });
  if (writeVerdict.outcome !== OUTCOME.COMMITTED) return;
  const visible = await waitPresentEverywhere(http, target, written.storagePath, { deadlineMs: ctx.convergenceMs });
  await run.writeJson('reads/F1-04g-write.json', { reads: visible.reads, storagePath: written.storagePath });
  const expected = expectedRecord({ message, organization, proposalId: captured.proposalId, wallet: signer.address });
  const fidelity = visible.present ? compareExpected(visible.reads, expected) : { equal: false, mismatches: [] };
  const strict = compareAcrossNodes(visible.reads);
  run.assert({
    assertionId: 'write.converged', evidence: 'reads/F1-04g-write.json',
    expected: `present on all ${target.size} validators with the submitted values (oak:proposalId = digest), identical across them`,
    observed: !visible.present ? `missing on ${visible.reads.filter((read) => read.status !== 200).map((read) => read.id).join(',')}`
      : (fidelity.equal && strict.equal ? 'present, exact, identical' : brief([...fidelity.mismatches, ...strict.differing])),
    scenarioId: 'F1-04g', status: pass(visible.present && fidelity.equal && strict.equal),
  });
  const derived = recordPath(`/${organization}/content`, { contentType: 'page', millis: captured.createdAt, proposalId: captured.proposalId });
  run.assert({
    assertionId: 'write.derived-path', expected: `storagePath ends with ${derived} (derived from signed createdAt and the digest, design Q1)`, kind: 'diagnostic',
    observed: written.storagePath, scenarioId: 'F1-04g', status: pass(written.storagePath.endsWith(derived)),
  });
  if (!visible.present) return;

  // The refusals. Fresh envelopes (c, d, e) are never accepted first, so a refusal is about the
  // defect and never a duplicate. `code` is required when the design names it; `suggest` is a
  // diagnostic only.
  const before = digestOf(await digestGate(ctx, 'F1-04', 'before-refusals'));
  const nowSeconds = Math.floor(Date.now() / 1_000);
  const bytes = randomBytes(64);
  const swapped = Buffer.from(bytes);
  swapped[0] ^= 0xff;
  const tampered = buildEnvelopeWrite({ domain, key, message: `oak harness F1-04d ${run.id}`, organization });
  const replayId = newProposalId();
  const cases = [
    {
      code: 'envelope_required', form: buildWrite({ key, message: `oak harness F1-04a legacy ${run.id}`, organization }), label: 'legacy', scenarioId: 'F1-04a', status: 400,
    },
    {
      code: 'proposal_id_mismatch', form: { ...captured, ethereumTxHash: replayId, proposalId: replayId }, label: 'replay-new-proposal-id', scenarioId: 'F1-04b', status: 400,
    },
    {
      file: { bytes: swapped, filename: 'f1-04c.bin', mimeType: 'application/octet-stream' },
      form: buildEnvelopeWrite({ binary: bytes, domain, key, message: `oak harness F1-04c ${run.id}`, mimeType: 'application/octet-stream', organization }),
      label: 'binary-swapped', scenarioId: 'F1-04c', suggest: { status: 400 },
    },
    {
      form: { ...tampered, message: `${tampered.message} (tampered)` }, label: 'message-tampered', scenarioId: 'F1-04d', suggest: { code: 'proposal_id_mismatch', status: 400 },
    },
    {
      form: buildEnvelopeWrite({ deadline: nowSeconds - 120, domain, key, message: `oak harness F1-04e ${run.id}`, organization }),
      label: 'deadline-expired', scenarioId: 'F1-04e', suggest: { status: 400 },
    },
    {
      form: captured, label: 'duplicate', reusesAccepted: true, scenarioId: 'F1-04f', suggest: { code: 'duplicate_proposal', status: 409 },
    },
  ];

  const rows = [];
  for (const testCase of cases) {
    await run.event('scenario.start', { label: testCase.label, scenarioId: testCase.scenarioId });
    const row = await submitForm(http, target, run, {
      endpoint: WRITE, file: testCase.file, form: testCase.form, kind: 'write', record: { case: testCase.scenarioId, message: testCase.form.message, organization },
    });
    rows.push(row);
    const refused = row.httpStatus >= 400 && row.httpStatus < 500;
    run.assert({
      assertionId: `${testCase.label}.refused`, evidence: 'ledger.ndjson',
      expected: testCase.code ? `HTTP ${testCase.status} ${testCase.code}` : 'refused with a 4xx (code left open by the design)',
      observed: `${answer(row)}; body ${brief(row.body, 160)}`, scenarioId: testCase.scenarioId,
      status: row.httpStatus === 0 ? STATUS.UNKNOWN : pass(testCase.code ? row.httpStatus === testCase.status && names(row, testCase.code) : refused),
    });
    if (testCase.suggest) {
      run.assert({
        assertionId: `${testCase.label}.code`, evidence: 'ledger.ndjson', kind: 'diagnostic',
        expected: `likely HTTP ${testCase.suggest.status}${testCase.suggest.code ? ` ${testCase.suggest.code}` : ''} (recorded, not required)`,
        observed: answer(row), scenarioId: testCase.scenarioId,
        status: pass(row.httpStatus === testCase.suggest.status && (!testCase.suggest.code || names(row, testCase.suggest.code))),
      });
    }
  }
  await sleep(Number(params.settleSeconds ?? 2) * 1_000);

  // No operation: every refused proposalId other than the accepted one never COMMITTED. One that
  // was wrongly accepted is followed to its terminal state first.
  for (const [index, testCase] of cases.entries()) {
    if (testCase.reusesAccepted) continue;
    const row = rows[index];
    const proposalId = testCase.form.proposalId;
    const verdict = isAccepted(row) ? await reconcile(http, target, run, row.operationId, { deadlineMs: ctx.terminalMs }) : null;
    const leader = await findLeader(http, target);
    const status = leader ? await http.request(`${leader.url}/v1/ops/operations/${encodeURIComponent(proposalId)}`) : null;
    const state = status?.status === 200 ? status.json?.state ?? null : null;
    const committed = verdict?.outcome === OUTCOME.COMMITTED || state === 'COMMITTED';
    run.assert({
      assertionId: `${testCase.label}.never-committed`, evidence: 'timeline.ndjson', expected: `proposal ${proposalId.slice(0, 12)}… never COMMITTED`,
      observed: `ops http ${status?.status ?? 0}${state ? ` state ${state}` : ''}${verdict ? `; accepted, then ${verdict.outcome}` : ''}`, scenarioId: testCase.scenarioId,
      status: !status || status.status === 0 ? STATUS.UNKNOWN : pass(!committed),
    });
    run.assert({
      assertionId: `${testCase.label}.no-operation`, evidence: 'timeline.ndjson', expected: 'no operation recorded for a request refused at entry (ops 404)', kind: 'diagnostic',
      observed: `ops http ${status?.status ?? 0}`, scenarioId: testCase.scenarioId, status: status?.status === 404 ? STATUS.PASS : STATUS.FAIL,
    });
  }

  const after = digestOf(await digestGate(ctx, 'F1-04', 'after-refusals'));
  run.assert({
    assertionId: 'digest.unchanged-by-refusals', evidence: 'exports/', expected: 'the strict state digest after the refusals equals the digest before them (no mutation)',
    observed: before && after ? (before === after ? `identical ${after.slice(0, 16)}…` : `${before.slice(0, 16)}… → ${after.slice(0, 16)}…`) : 'a digest is missing',
    scenarioId: 'F1-04', status: before && after ? pass(before === after) : STATUS.UNKNOWN,
  });

  // F1-04g (delete): an envelope delete of the written node commits and leaves every head.
  const del = buildEnvelopeDelete({ contentPath: written.storagePath, domain, key });
  const deleted = await submitForm(http, target, run, { endpoint: DELETE, form: del, kind: 'delete', record: { case: 'g-delete', storagePath: written.storagePath } });
  run.assert({
    assertionId: 'delete.accepted', evidence: 'ledger.ndjson', expected: 'HTTP 202 with operationId equal to the envelope digest',
    observed: `${answer(deleted)} op=${deleted.operationId ?? '-'}`, scenarioId: 'F1-04g',
    status: deleted.httpStatus === 0 ? STATUS.UNKNOWN : pass(isAccepted(deleted) && String(deleted.operationId).toLowerCase() === del.proposalId),
  });
  if (!isAccepted(deleted)) return;
  const deleteVerdict = await reconcile(http, target, run, deleted.operationId, { deadlineMs: ctx.terminalMs });
  run.assert({
    assertionId: 'delete.terminal', evidence: 'timeline.ndjson', expected: `COMMITTED within ${ctx.terminalMs / 1_000}s`,
    observed: `${deleteVerdict.outcome}${deleteVerdict.reason ? ` (${deleteVerdict.reason})` : ''} after ${deleteVerdict.elapsedMs}ms`, scenarioId: 'F1-04g',
    status: deleteVerdict.outcome === OUTCOME.UNKNOWN ? STATUS.UNKNOWN : pass(deleteVerdict.outcome === OUTCOME.COMMITTED),
  });
  if (deleteVerdict.outcome !== OUTCOME.COMMITTED) return;
  const gone = await waitAbsentEverywhere(http, target, written.storagePath, { deadlineMs: ctx.convergenceMs });
  run.assert({
    assertionId: 'delete.removed-from-head', evidence: 'timeline.ndjson', expected: `the written node absent (404) on all ${target.size} validators`,
    observed: gone.absent ? `absent after ${gone.elapsedMs}ms` : `still present on ${gone.reads.filter((read) => read.status === 200).map((read) => read.id).join(',') || '-'}`,
    scenarioId: 'F1-04g', status: gone.absent ? STATUS.PASS : (gone.unreachable ? STATUS.UNKNOWN : STATUS.FAIL),
  });
  await digestGate(ctx, 'F1-04g', 'converged');
}

// ---------------------------------------------------------------------------------------
// S3-04 registration after failover (class C, gate D5). A registration is kept only by the validator
// that received it (RegistrationHandler); the harness default registers everywhere, which hides that.
// Here a writer and an idle wallet register on the leader only; the writer commits, the leader is
// stopped, and both try again through the new leader. Whether the writer is admitted (the new leader
// rebuilds its registration from wallet content: ServerContext.findClientRegistrationByWallet) or
// refused (403) is recorded, not judged: registration's fate is an open x402 design decision. Required:
// no committed write lost or duplicated, every accepted write terminal, refusals clean.

export async function registrationAfterFailover(base, params) {
  const ctx = context(base, params);
  const { http, run, target } = ctx;
  const scenarioId = 'S3-04';
  const mode = params.mode === 'kill' ? 'kill' : 'term';
  const all = target.nodes.map((node) => node.id);
  const pre = await gateSettled(ctx, scenarioId, 'before-fault');
  if (!pre.settled) return;
  const oldLeader = pre.leader;
  const survivors = all.filter((id) => id !== oldLeader.id);
  const writer = harnessSigner(`${ctx.seed}/D5-writer`);
  const idle = harnessSigner(`${ctx.seed}/D5-idle`);
  const organization = `Harness${randomBytes(3).toString('hex')}`;

  for (const [who, signer] of [['writer', writer], ['idle', idle]]) {
    const row = await registerOnMember(http, oldLeader.url, run, signer);
    run.assert({
      assertionId: `registration.${who}.leader-only`, evidence: 'ledger.ndjson', expected: `register-client 2xx on the leader (member ${oldLeader.id}) only`,
      observed: `http ${row.httpStatus}`, scenarioId, status: row.httpStatus === 0 ? STATUS.UNKNOWN : pass(row.httpStatus >= 200 && row.httpStatus < 300),
    });
  }

  const send = async (signer, leaderUrl, label) => {
    const message = `oak harness ${scenarioId} ${label} ${run.id}`;
    const { form } = await signedWriteForm(http, target, run, { message, organization, signer });
    return submitForm(http, target, run, { endpoint: '/v1/propose-write', form, kind: 'write', leaderUrl, record: { case: label, message, organization } });
  };
  const before = [];
  const beforeOutcomes = [];
  for (let index = 0; index < Number(params.writesBefore ?? 2); index += 1) {
    const row = await send(writer, oldLeader.url, `before-${index}`);
    const verdict = isAccepted(row) ? await reconcile(http, target, run, row.operationId, { deadlineMs: ctx.terminalMs }) : null;
    beforeOutcomes.push(verdict?.outcome ?? `http ${row.httpStatus}`);
    if (verdict?.outcome === OUTCOME.COMMITTED) before.push(row);
  }
  const visibleBefore = await waitVisible(ctx, before, all);
  run.assert({
    assertionId: 'before-fault.committed', evidence: 'ledger.ndjson', expected: `${params.writesBefore ?? 2} writes by the leader-registered wallet COMMITTED and visible on every member`,
    observed: `${beforeOutcomes.join(',')}; visible ${visibleBefore.filter(Boolean).length}/${before.length}`, scenarioId,
    status: pass(before.length === Number(params.writesBefore ?? 2) && visibleBefore.every(Boolean)),
  });
  if (!before.length) return;

  if (!(await injectStop(ctx, scenarioId, oldLeader.id, mode))) return;
  const election = await gateSettled(ctx, scenarioId, 'new-leader', { deadlineMs: Number(params.electionSeconds ?? 90) * 1_000, members: survivors });
  if (!election.settled) {
    await restartMember(ctx, scenarioId, oldLeader.id);
    return;
  }
  const newLeader = election.leader;

  // The writer through the new leader: recovered from its content, or refused.
  const after = await send(writer, newLeader.url, 'writer-after-failover');
  run.assert({
    assertionId: 'registration.writer.after-failover', evidence: 'ledger.ndjson', kind: 'diagnostic',
    expected: 'recorded: accepted (registration rebuilt from the wallet\'s content on the new leader) or 403 (registration lost with the old leader)',
    note: 'registration\'s fate is a pending x402 design decision (gate A9); not judged', observed: answer(after), scenarioId,
    status: isAccepted(after) ? STATUS.PASS : STATUS.FAIL,
  });
  const idleRow = await send(idle, newLeader.url, 'idle-after-failover');
  run.assert({
    assertionId: 'registration.idle.after-failover', evidence: 'ledger.ndjson', kind: 'diagnostic',
    expected: '403: a wallet registered only on the old leader that never wrote has nothing to rebuild a registration from',
    observed: answer(idleRow), scenarioId, status: pass(idleRow.httpStatus === 403),
  });

  // Every accepted write terminal; every refusal clean (4xx) and never committed.
  const attempts = [{ label: 'writer', row: after, signer: writer }, { label: 'idle', row: idleRow, signer: idle }];
  const committedAfter = [];
  for (const attempt of attempts) {
    const { row } = attempt;
    if (isAccepted(row)) {
      const verdict = await reconcile(http, target, run, row.operationId, { deadlineMs: ctx.terminalMs });
      run.assert({
        assertionId: `${attempt.label}.after-failover.terminal`, evidence: 'timeline.ndjson', expected: 'an accepted write reaches COMMITTED',
        observed: `${verdict.outcome}${verdict.reason ? ` (${verdict.reason})` : ''}`, scenarioId,
        status: verdict.outcome === OUTCOME.UNKNOWN ? STATUS.UNKNOWN : pass(verdict.outcome === OUTCOME.COMMITTED),
      });
      if (verdict.outcome === OUTCOME.COMMITTED) committedAfter.push(attempt);
    } else {
      const ops = await http.request(`${newLeader.url}/v1/ops/operations/${encodeURIComponent(row.proposalId)}`);
      run.assert({
        assertionId: `${attempt.label}.after-failover.refusal-clean`, evidence: 'ledger.ndjson',
        expected: 'a refused write is refused with a 4xx and leaves no operation (ops 404)',
        observed: `${answer(row)}; ops http ${ops.status}${ops.json?.state ? ` state ${ops.json.state}` : ''}`, scenarioId,
        status: row.httpStatus === 0 || ops.status === 0 ? STATUS.UNKNOWN : pass(row.httpStatus >= 400 && row.httpStatus < 500 && ops.status === 404),
      });
    }
  }

  await restartMember(ctx, scenarioId, oldLeader.id);
  const post = await gateSettled(ctx, scenarioId, 'after-recovery', { deadlineMs: ctx.recoveryMs });
  if (!post.settled) return;
  const writerRows = [...before, ...committedAfter.filter((attempt) => attempt.label === 'writer').map((attempt) => attempt.row)];
  await waitVisible(ctx, writerRows, all);
  await assertFidelity(ctx, { label: 'writer-after-recovery', members: all, rows: writerRows, scenarioId, signer: writer });
  const idleRows = committedAfter.filter((attempt) => attempt.label === 'idle').map((attempt) => attempt.row);
  if (idleRows.length) {
    await waitVisible(ctx, idleRows, all);
    await assertFidelity(ctx, { label: 'idle-after-recovery', members: all, rows: idleRows, scenarioId, signer: idle });
  }
  const committed = [...writerRows, ...idleRows];
  const copies = await Promise.all(committed.map((row) => copiesOf(ctx, row, all)));
  run.assert({
    assertionId: 'no-duplicates', evidence: 'ledger.ndjson', expected: 'exactly one node per committed proposal on every member',
    observed: copies.map((counts) => counts.map((count) => count ?? '?').join('/')).join(' '), scenarioId,
    status: copies.some((counts) => counts.includes(null)) ? STATUS.UNKNOWN : pass(copies.every((counts) => counts.every((count) => count === 1))),
  });
  await digestGate(ctx, scenarioId, 'after-recovery');
}

// ---------------------------------------------------------------------------------------
// Settlement label (gate D6): in mock every surface says `settlement: simulated`, on every member and,
// with leaderChange, after a leader TERM (answers from replicated state). /v1/settlement/proposals/{id}
// proofs live in the verifying leader's memory: each 200 must say simulated, the accepting leader
// must answer 200, and the 404s of the other members are recorded.

const SIMULATED = 'simulated';

function parseBody(row) {
  try {
    return JSON.parse(row.body ?? '');
  } catch (_error) {
    return null;
  }
}

async function settlementSurfaces(ctx, { expectProofFrom = null, label, members, operationId }) {
  const nodes = members.map((id) => ctx.target.nodes[id]);
  const id = encodeURIComponent(operationId);
  const answers = await Promise.all(nodes.map(async (node) => {
    const [ops, status, settlement] = await Promise.all([
      ctx.http.request(`${node.url}/v1/ops/operations/${id}`),
      ctx.http.request(`${node.url}/v1/proposals/${id}/status`),
      ctx.http.request(`${node.url}/v1/settlement/proposals/${id}`),
    ]);
    const view = (response) => ({ answeredFrom: response.json?.answeredFrom ?? null, settlement: response.json?.settlement ?? null, status: response.status });
    return { id: node.id, ops: view(ops), settlement: view(settlement), status: view(status) };
  }));
  await ctx.run.writeJson(`surfaces/${label}.json`, answers);
  const show = (key) => answers.map((answer) => `${answer.id}:${answer[key].status}/${answer[key].settlement ?? '-'}`).join(' ');
  const unknown = (key) => answers.some((answer) => answer[key].status === 0);
  for (const [key, route] of [['ops', '/v1/ops/operations/{id}'], ['status', '/v1/proposals/{id}/status']]) {
    ctx.run.assert({
      assertionId: `${label}.${key}`, evidence: `surfaces/${label}.json`, expected: `GET ${route} answers 200 with settlement ${SIMULATED} on members ${members.join(',')}`,
      observed: show(key), scenarioId: 'SETTLE', status: unknown(key) ? STATUS.UNKNOWN : pass(answers.every((answer) => answer[key].status === 200 && answer[key].settlement === SIMULATED)),
    });
  }
  const proofs = answers.filter((answer) => answer.settlement.status === 200);
  const proofFromLeader = expectProofFrom === null || proofs.some((answer) => answer.id === expectProofFrom);
  ctx.run.assert({
    assertionId: `${label}.settlement`, evidence: `surfaces/${label}.json`,
    expected: `every 200 from GET /v1/settlement/proposals/{id} says settlement ${SIMULATED}${expectProofFrom === null ? '' : `, and the verifying leader (member ${expectProofFrom}) answers 200`}`,
    observed: show('settlement'), scenarioId: 'SETTLE',
    status: unknown('settlement') ? STATUS.UNKNOWN : pass(proofFromLeader && proofs.every((answer) => answer.settlement.settlement === SIMULATED)),
  });
  ctx.run.assert({
    assertionId: `${label}.settlement-everywhere`, evidence: `surfaces/${label}.json`, kind: 'diagnostic',
    expected: 'every member can answer the settlement lookup (mock proofs live only in the verifying leader\'s memory)',
    observed: `${proofs.length}/${answers.length} answer 200`, scenarioId: 'SETTLE', status: pass(proofs.length === answers.length),
  });
  ctx.run.assert({
    assertionId: `${label}.answered-from`, evidence: `surfaces/${label}.json`, kind: 'diagnostic', expected: 'recorded: queue or replicated-state per member',
    observed: answers.map((answer) => `${answer.id}:${answer.ops.answeredFrom ?? 'queue'}`).join(' '), scenarioId: 'SETTLE', status: STATUS.PASS,
  });
}

function assertAccepted(ctx, row, label) {
  const body = parseBody(row);
  ctx.run.assert({
    assertionId: `${label}.202`, evidence: 'ledger.ndjson', expected: `HTTP 202 whose body says settlement ${SIMULATED}`,
    observed: `${answer(row)} settlement ${body?.settlement ?? '-'}`, scenarioId: 'SETTLE',
    status: row.httpStatus === 0 ? STATUS.UNKNOWN : pass(isAccepted(row) && body?.settlement === SIMULATED),
  });
  return isAccepted(row);
}

export async function settlementLabel(base, params) {
  const leaderChange = params.leaderChange === true;
  const ctx = leaderChange ? context(base, params)
    : { ...base, convergenceMs: Number(params.convergenceSeconds ?? 60) * 1_000, terminalMs: Number(params.terminalSeconds ?? 90) * 1_000 };
  const { http, run, target } = ctx;
  const all = target.nodes.map((node) => node.id);
  const pre = await gateSettled(ctx, 'SETTLE', 'before');
  if (!pre.settled) return;

  const configs = await Promise.all(target.nodes.map(async (node) => ({ id: node.id, response: await http.request(`${node.url}/v1/blockchain/config`) })));
  await run.writeJson('surfaces/blockchain-config.json', configs.map(({ id, response }) => ({ id, json: response.json, status: response.status })));
  run.assert({
    assertionId: 'config.settlement', evidence: 'surfaces/blockchain-config.json', expected: `GET /v1/blockchain/config says mode mock and settlement ${SIMULATED} on every member`,
    observed: configs.map(({ id, response }) => `${id}:${response.status}/${response.json?.mode ?? '-'}/${response.json?.settlement ?? '-'}`).join(' '), scenarioId: 'SETTLE',
    status: configs.some(({ response }) => response.status === 0) ? STATUS.UNKNOWN
      : pass(configs.every(({ response }) => response.status === 200 && response.json?.mode === 'mock' && response.json?.settlement === SIMULATED)),
  });

  const signer = harnessSigner(`${ctx.seed}/D6`);
  const organization = `Harness${randomBytes(3).toString('hex')}`;
  const commit = async (row, label) => {
    if (!assertAccepted(ctx, row, label)) return null;
    const verdict = await reconcile(http, target, run, row.operationId, { deadlineMs: ctx.terminalMs });
    run.assert({
      assertionId: `${label}.terminal`, evidence: 'timeline.ndjson', expected: 'COMMITTED', observed: verdict.outcome, scenarioId: 'SETTLE',
      status: verdict.outcome === OUTCOME.UNKNOWN ? STATUS.UNKNOWN : pass(verdict.outcome === OUTCOME.COMMITTED),
    });
    return verdict.outcome === OUTCOME.COMMITTED ? row : null;
  };

  const write = await commit(await submitWrite(http, target, run, { message: `oak harness SETTLE write ${run.id}`, organization, signer }), 'write');
  if (!write) return;
  await waitVisible(ctx, [write], all);
  await settlementSurfaces(ctx, { expectProofFrom: pre.leader.id, label: 'write', members: all, operationId: write.operationId });
  const extra = await commit(await submitWrite(http, target, run, { message: `oak harness SETTLE write-2 ${run.id}`, organization, signer }), 'write-2');
  if (extra) await waitVisible(ctx, [extra], all);
  const del = extra ? await commit(await submitDelete(http, target, run, { contentPath: extra.storagePath, signer }), 'delete') : null;
  if (del) await settlementSurfaces(ctx, { expectProofFrom: pre.leader.id, label: 'delete', members: all, operationId: del.operationId });
  if (!leaderChange) return;

  // Leader TERM: every survivor answers from replicated state with the same label.
  const oldLeader = pre.leader.id;
  const survivors = all.filter((id) => id !== oldLeader);
  if (!(await injectStop(ctx, 'S3-04', oldLeader, 'term'))) return;
  const election = await gateSettled(ctx, 'S3-04', 'new-leader', { deadlineMs: Number(params.electionSeconds ?? 90) * 1_000, members: survivors });
  if (election.settled) {
    await settlementSurfaces(ctx, { label: 'write-after-failover', members: survivors, operationId: write.operationId });
    const fresh = await commit(await submitWrite(http, target, run, { message: `oak harness SETTLE new-leader ${run.id}`, organization, signer }), 'new-leader-write');
    if (fresh) await settlementSurfaces(ctx, { expectProofFrom: election.leader.id, label: 'new-leader-write', members: survivors, operationId: fresh.operationId });
  }
  await restartMember(ctx, 'S3-04', oldLeader);
  const post = await gateSettled(ctx, 'S3-04', 'after-recovery', { deadlineMs: ctx.recoveryMs });
  if (!post.settled) return;
  await settlementSurfaces(ctx, { label: 'write-after-recovery', members: all, operationId: write.operationId });
  await digestGate(ctx, 'S3-04', 'after-recovery');
}

export const SCENARIOS = Object.freeze({
  'admission-envelope': admissionEnvelope,
  'registration-after-failover': registrationAfterFailover,
  'settlement-label': settlementLabel,
});
