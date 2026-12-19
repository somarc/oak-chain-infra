// P9 adversarial and protocol contracts over live HTTP (risk class B), charter §7 phase 9 and orientation
// Track K: low-rate malformed requests, the wrong-leader contract, and no-leader/no-quorum where class B
// can reach them. Raw Aeron frame fuzzing belongs in unit/embedded tests, not here.
//
// Every refusal the validator governs goes through ApiErrorUtil.sendJsonError, whose body always carries a
// `code` ({success:false, error, code, status}); so a governed refusal is a 4xx whose JSON names a code.
// Required: every malformed request gets one, none gets a 5xx or a transport failure, no malformed proposal
// creates an operation, the strict digest is unchanged, and no validator process dies. A follower answers
// a write with a 307/308 whose Location names the leader and the route, and creates nothing.
//
// The run refuses the long-lived legacy root: a probe that the validator wrongly accepts mutates state.

import { randomBytes } from 'node:crypto';

import { buildDelete, buildWrite, testKey } from '../tx.mjs';
import { harnessSigner, OUTCOME, reconcile, registerWallet, resubmit, submitWrite } from './client.mjs';
import { STATUS } from './evidence.mjs';
import { digestGate, gateSettled } from './fault-scenarios.mjs';
import { normalizeNodeUrl } from './http.mjs';
import { waitPresentEverywhere } from './oracle.mjs';
import { processState as defaultProcessState } from './target.mjs';

const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SID = 'P9';
export const PROTOCOL_BUDGET = Object.freeze({ attempts: 50 });

function brief(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export const codeOf = (response) => {
  const code = response?.json?.code ?? response?.json?.error?.code ?? null;
  return typeof code === 'string' && code.trim() ? code : null;
};
export const isGoverned = (response) => response.status >= 400 && response.status < 500 && Boolean(codeOf(response));

const WRITE = '/v1/propose-write';
const DELETE = '/v1/propose-delete';

// The malformed matrix. Each case breaks one thing of an otherwise valid request from a registered wallet
// (so an earlier check cannot hide the one under test); `proposalId` marks cases whose id must never
// become an operation.
export function malformedCases({ committed, other, signer, unregistered }) {
  const organization = `P9${randomBytes(2).toString('hex')}`;
  const write = (overrides = {}, spec = {}) => {
    const form = { ...buildWrite({ key: (spec.key ?? signer).privateKey, message: spec.message ?? `oak harness P9 probe ${randomBytes(4).toString('hex')}`, organization }), ...overrides };
    return { form, method: 'POST', path: WRITE, proposalId: form.proposalId };
  };
  const del = (contentPath, overrides = {}) => {
    const form = { ...buildDelete({ contentPath, key: signer.privateKey }), ...overrides };
    return { form, method: 'POST', path: DELETE, proposalId: form.proposalId };
  };
  const otherPath = `/oak-chain/${other.address.slice(2, 4).toLowerCase()}/${other.address.slice(4, 6).toLowerCase()}/${other.address.slice(6, 8).toLowerCase()}/${other.address.toLowerCase()}/${organization}/content/page/page-1-${'0'.repeat(8)}`;
  const multipart = '--P9BOUNDARY\r\nContent-Disposition: form-data; name="file"; filename="x.bin"\r\nContent-Type: application/octet-stream\r\n\r\nabc';
  return [
    { body: '{"walletAddress": "0x', headers: { 'Content-Type': 'application/json' }, id: 'json-body-malformed', method: 'POST', path: WRITE },
    { body: '%%%&&==%zz&message', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, id: 'form-garbage', method: 'POST', path: WRITE },
    { form: {}, id: 'fields-missing', method: 'POST', path: WRITE },
    { id: 'wallet-malformed', ...write({ walletAddress: 'not-a-wallet' }) },
    { id: 'wallet-unregistered', ...write({}, { key: unregistered }) },
    { id: 'organization-traversal', ...write({ organization: '../../etc' }) },
    { id: 'organization-oversized', ...write({ organization: 'o'.repeat(65) }) },
    { id: 'signature-missing', ...write({ signature: '' }) },
    { id: 'signature-not-hex', ...write({ signature: `0x${'zz'.repeat(65)}` }) },
    { id: 'signature-wrong', ...write({ signature: buildWrite({ key: signer.privateKey, message: 'a different message' }).signature }) },
    { id: 'tx-hash-malformed', ...write({ ethereumTxHash: 'not-a-hash' }) },
    { id: 'proposal-id-not-hex', ...write({ proposalId: `0x${'z'.repeat(64)}` }) },
    { id: 'proposal-id-short', ...write({ proposalId: '0x1234' }) },
    { body: multipart, headers: { 'Content-Type': 'multipart/form-data; boundary=P9BOUNDARY' }, id: 'binary-multipart-truncated', method: 'POST', path: WRITE },
    { id: 'delete-traversal', ...del('/oak-chain/../../etc/passwd') },
    { id: 'delete-wrong-owner', ...del(otherPath) },
    { id: 'delete-proposal-id-not-hex', ...del(committed?.storagePath ?? otherPath, { proposalId: `0x${'g'.repeat(64)}` }) },
    { duplicateOf: committed, id: 'duplicate-proposal' },
    { form: { clientId: '', clientUrl: 'not a url', walletAddress: 'bad' }, id: 'register-malformed', method: 'POST', path: '/v1/register-client' },
    { id: 'method-get-propose-write', method: 'GET', path: WRITE },
    { id: 'method-delete-config', method: 'DELETE', path: '/v1/config' },
    { id: 'ops-id-not-hex', method: 'GET', path: '/v1/ops/operations/not-hex' },
    { id: 'status-id-not-hex', method: 'GET', path: '/v1/proposals/zz/status' },
    { id: 'blob-id-not-hex', method: 'GET', path: '/api/blob/zz-not-hex' },
    { id: 'blob-traversal', method: 'GET', path: '/api/blob/..%2F..%2F..%2Fetc%2Fpasswd' },
    // Blob ids are [A-Za-z0-9._-]{1,256} (BlobUrlSigner), so 'zz' is valid and an unconfigured member honestly
    // answers 503 blob_url_signing_not_configured; '~' is outside the rule, so the id must be refused first.
    { id: 'download-url-id-malformed', method: 'GET', path: '/v1/binary/download-url/not~an~id' },
    { id: 'explore-traversal', method: 'GET', path: `/api/explore?path=${encodeURIComponent('/../../../etc/passwd')}` },
    { auth: true, headers: { Authorization: '' }, id: 'auth-missing', method: 'GET', path: '/v1/config' },
    { auth: true, headers: { Authorization: `Bearer wrong-${randomBytes(8).toString('hex')}` }, id: 'auth-wrong', method: 'GET', path: '/v1/config' },
    // Legacy contentType is joined into the storage path twice, as its own collection and in the name
    // (WriteProposalHandler: contentRoot + "/" + collection + "/" + contentType + "-" + …), and must be
    // refused at ingress (jackrabbit-oak #43): last, so a wrong acceptance cannot hide the cases above.
    { id: 'legacy-content-type-traversal', ...write({ contentType: '../../escape' }) },
  ];
}

export async function adversarial(base, params) {
  if (base.target.isLegacyRoot) throw new Error(`${SID} refuses the long-lived legacy root ${base.target.runtimeRoot}: a probe the validator wrongly accepts mutates state`);
  const { http, run, target } = base;
  const ctx = { ...base, convergenceMs: Number(params.convergenceSeconds ?? 60) * 1_000 };
  const spacingMs = Number(params.spacingMs ?? 300);
  const terminalMs = Number(params.terminalSeconds ?? 90) * 1_000;
  const getProcess = base.processState ?? defaultProcessState;
  const skip = new Set(params.skipCases ?? []);

  const pre = await gateSettled(ctx, SID, 'before-probes');
  if (!pre.settled) return;
  const leaderUrl = pre.leader.url;
  const followers = target.nodes.filter((node) => node.id !== pre.leader.id);
  const signer = harnessSigner(`${base.seed}/${SID}`);
  const unregistered = testKey(`p9-unregistered/${base.seed}`);
  const other = testKey(`p9-other/${base.seed}`);
  const organization = `P9${randomBytes(3).toString('hex')}`;
  const registration = await registerWallet(http, target, run, signer);
  if (!(registration.httpStatus >= 200 && registration.httpStatus < 300)) {
    run.assert({ assertionId: 'wallet-registered', expected: 'register-client 2xx', observed: `http ${registration.httpStatus}`, scenarioId: SID, status: STATUS.FAIL });
    return;
  }

  // Positive control: one valid write commits and converges (and is the duplicate case's target).
  const sentinel = await submitWrite(http, target, run, { message: `oak harness ${SID} sentinel ${run.id}`, organization, signer });
  const verdict = sentinel.operationId ? await reconcile(http, target, run, sentinel.operationId, { deadlineMs: terminalMs }) : null;
  const visible = verdict?.outcome === OUTCOME.COMMITTED ? await waitPresentEverywhere(http, target, sentinel.storagePath, { deadlineMs: ctx.convergenceMs }) : { present: false };
  run.assert({
    assertionId: 'sentinel.committed', evidence: 'ledger.ndjson', expected: 'one valid write COMMITTED and on every member before the probes (the validator does not refuse everything)',
    observed: `http ${sentinel.httpStatus} → ${verdict?.outcome ?? '-'}; visible ${visible.present}`, scenarioId: SID, status: pass(verdict?.outcome === OUTCOME.COMMITTED && visible.present),
  });
  if (!visible.present) return;
  const pidsBefore = (await Promise.all(target.nodes.map(getProcess))).map((proc) => proc.pid ?? null);
  const before = await digestGate(ctx, SID, 'before-probes');

  const configJson = (await http.request(`${leaderUrl}/v1/config`)).json;
  const authRequired = String((configJson?.pids ?? []).find((entry) => String(entry.pid).endsWith('TokenAuthTuningConfig'))?.attributes?.find((attribute) => attribute.id === 'auth.required')?.value ?? 'unknown');
  const cases = malformedCases({ committed: sentinel, other, signer, unregistered }).filter((entry) => !skip.has(entry.id));
  if (cases.length + followers.length + 1 > PROTOCOL_BUDGET.attempts) throw new Error(`${SID} would send ${cases.length + followers.length + 1} requests; its budget is ${PROTOCOL_BUDGET.attempts}`);

  const answers = [];
  for (const entry of cases) {
    const response = entry.duplicateOf
      ? await (async () => {
        const row = await resubmit(http, target, run, entry.duplicateOf, { leaderUrl });
        return { json: row.body ? (() => { try { return JSON.parse(row.body); } catch (_error) { return null; } })() : null, status: row.httpStatus, text: row.body };
      })()
      : await http.request(`${leaderUrl}${entry.path}`, { body: entry.body, followRedirects: false, form: entry.form ?? null, headers: entry.headers ?? {}, method: entry.method, timeout: 10_000 });
    const answer = { code: codeOf(response), error: response.error ?? null, id: entry.id, proposalId: entry.proposalId ?? null, status: response.status };
    answers.push(answer);
    await run.appendLedger({ body: String(response.text ?? '').slice(0, 500), case: entry.id, httpStatus: response.status, kind: 'probe', method: entry.method ?? 'POST', path: entry.path ?? WRITE });
    const authCase = entry.auth && authRequired !== 'true';
    run.assert({
      assertionId: `case.${entry.id}`, evidence: 'ledger.ndjson', expected: 'a governed refusal: 4xx with a JSON code', kind: authCase ? 'diagnostic' : 'required',
      note: authCase ? `auth.required is ${authRequired} on this cluster: a missing or wrong token is not refused` : '',
      observed: `http ${response.status}${answer.code ? ` ${answer.code}` : ''}${response.error ? ` (${response.error})` : ''}`, scenarioId: SID, status: pass(isGoverned(response)),
    });
    await sleep(spacingMs);
  }

  // Wrong leader: a write posted to a follower is redirected to the leader's route and creates nothing.
  const redirects = [];
  for (const follower of followers) {
    const form = buildWrite({ key: signer.privateKey, message: `oak harness ${SID} redirect ${follower.id} ${run.id}`, organization });
    const response = await http.request(`${follower.url}${WRITE}`, { followRedirects: false, form, method: 'POST', timeout: 10_000 });
    const location = response.location ? new URL(response.location, follower.url) : null;
    redirects.push({
      id: follower.id, location: response.location ?? null, ok: (response.status === 307 || response.status === 308) && location !== null
        && normalizeNodeUrl(location.origin) === normalizeNodeUrl(leaderUrl) && location.pathname === WRITE,
      proposalId: form.proposalId, status: response.status,
    });
    answers.push({ code: codeOf(response), id: `redirect-${follower.id}`, proposalId: form.proposalId, status: response.status });
    await run.appendLedger({ case: `redirect-${follower.id}`, httpStatus: response.status, kind: 'probe', location: response.location ?? null, proposalId: form.proposalId });
    await sleep(spacingMs);
  }
  run.assert({
    assertionId: 'wrong-leader.redirect', evidence: 'ledger.ndjson', expected: 'a write posted to each follower answers 307/308 with Location naming the leader and /v1/propose-write (not followed)',
    observed: redirects.map((entry) => `${entry.id}: ${entry.status} ${entry.location ?? '-'}`).join(' | '), scenarioId: SID, status: pass(redirects.length > 0 && redirects.every((entry) => entry.ok)),
  });
  run.assert({
    assertionId: 'no-leader.contract', expected: 'with no leader, a write is refused with a governed 503', kind: 'diagnostic',
    note: 'needs a fault (class C): see q4-quorum-envelope (Q4-02) and d5-crash-windows (D5-02 refusal)', observed: 'not exercised in class B', scenarioId: SID, status: STATUS.UNKNOWN,
  });
  run.assert({
    assertionId: 'no-quorum.contract', expected: 'without quorum, a write is refused (503 service_unavailable, no_quorum) and never commits', kind: 'diagnostic',
    note: 'needs two members down or paused (class C/D): see q4-quorum-envelope and d5-crash-windows D5-02', observed: 'not exercised in class B', scenarioId: SID, status: STATUS.UNKNOWN,
  });

  // Nothing broke and nothing changed.
  const fivexx = answers.filter((answer) => answer.status === 0 || answer.status >= 500);
  run.assert({
    assertionId: 'no-5xx', evidence: 'ledger.ndjson', expected: 'no probe answered 5xx or failed in transport',
    observed: fivexx.length ? brief(fivexx.map((answer) => `${answer.id}: ${answer.status}${answer.code ? ` ${answer.code}` : ''}${answer.error ? ` ${answer.error}` : ''}`)) : `${answers.length} answers, none 5xx`, scenarioId: SID,
    status: pass(fivexx.length === 0),
  });
  await sleep(Number(params.settleMs ?? 1_000));
  const ids = answers.map((answer) => answer.proposalId).filter((id) => id && /^0x[0-9a-f]{64}$/i.test(id) && id.toLowerCase() !== String(sentinel.proposalId).toLowerCase());
  const created = [];
  for (const id of ids) {
    for (const node of target.nodes) {
      const response = await http.request(`${node.url}/v1/proposals/${encodeURIComponent(id)}/status`);
      if (response.status !== 404) created.push(`${id.slice(0, 12)}… on ${node.id}: http ${response.status}`);
    }
  }
  run.assert({
    assertionId: 'no-operation', evidence: 'ledger.ndjson', expected: `none of the ${ids.length} refused or redirected proposal ids is known to any member (/v1/proposals/{id}/status 404)`,
    observed: created.length ? brief(created) : 'none known', scenarioId: SID, status: pass(created.length === 0),
  });
  const pidsAfter = (await Promise.all(target.nodes.map(getProcess))).map((proc) => proc.pid ?? null);
  run.assert({
    assertionId: 'processes.survived', evidence: 'timeline.ndjson', expected: 'no validator process exited or was replaced',
    observed: pidsBefore.map((pid, index) => `${index}:${pid}→${pidsAfter[index]}`).join(' '), scenarioId: SID,
    status: pass(pidsBefore.every((pid, index) => pid !== null && pid === pidsAfter[index])),
  });
  const after = await digestGate(ctx, SID, 'after-probes');
  const digestOf = (comparison) => (comparison && !comparison.unknown.length && comparison.equal ? Object.values(comparison.digests)[0] : null);
  run.assert({
    assertionId: 'digest.unchanged', evidence: 'exports/', expected: 'the strict digest of / after the probes equals the one before them (no state mutation)',
    observed: digestOf(before) && digestOf(after) ? (digestOf(before) === digestOf(after) ? `identical ${digestOf(after).slice(0, 16)}…` : `${digestOf(before).slice(0, 16)}… → ${digestOf(after).slice(0, 16)}…`) : 'a digest is missing',
    scenarioId: SID, status: digestOf(before) && digestOf(after) ? pass(digestOf(before) === digestOf(after)) : STATUS.UNKNOWN,
  });
}

export const SCENARIOS = Object.freeze({ adversarial });
