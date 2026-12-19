// Binaries and deletes (gate D2, D7):
//
//   f1-binary-convergence (class B, F1-06): small and >4 KiB binaries written with legacy and envelope
//     signing; their BYTES, fetched from every member through the token-gated HTTP API, equal what the
//     client wrote and each other, and every external binary the strict export references anywhere in
//     the store is readable on every member with the bytes its blob id names.
//   f1-redirect-and-deletes-under-fault (class C, F1-03 + F1-02 + S3-02): a write posted to each follower
//     answers 307/308 to the leader with Location, creates no operation, and commits once when resent to
//     the Location; then envelope deletes (single nodes, a subtree, a whole wallet namespace) and binary
//     writes are interleaved while a follower is SIGKILLed; every accepted operation ends COMMITTED, the
//     deleted nodes are absent on every member after the follower is back, the binaries' bytes match,
//     and the strict digests are equal.

import { randomBytes } from 'node:crypto';

import { blobIdOf, contentRootOf, FILE_DATA } from '../record.mjs';
import {
  envelopeDomain, harnessSigner, OUTCOME, reconcile, registerWallet, SIGNING, signedDeleteForm, signedWriteForm, submitForm,
} from './client.mjs';
import { blobEverywhere, blobIdExpectation, blobIdNames, exportedBlobIds } from './blobs.mjs';
import { STATUS } from './evidence.mjs';
import {
  commitWrites, context, copiesOf, digestGate, gateSettled, injectStop, restartMember,
} from './fault-scenarios.mjs';
import { normalizeNodeUrl } from './http.mjs';
import { compareAcrossNodes, waitAbsentEverywhere, waitPresentEverywhere } from './oracle.mjs';

const WRITE = '/v1/propose-write';
const DELETE = '/v1/propose-delete';
const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const isAccepted = (row) => (row.httpStatus === 200 || row.httpStatus === 202) && Boolean(row.operationId);
const answer = (row) => `http ${row.httpStatus}${row.errorCode ? ` code ${row.errorCode}` : ''}${row.error ? ` (${row.error})` : ''}`;

function brief(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const describeBlob = (check) => (check.readable
  ? `${check.identical ? 'identical' : 'DIFFERENT'} on ${check.answers.length} members (${check.answers.map((a) => `${a.id}:${a.sha256?.slice(0, 10)}…/${a.length} via ${a.via}`).join(' ')})${check.matches === false ? '; not the expected bytes' : ''}`
  : `unreadable on ${check.answers.filter((a) => a.status !== 200).map((a) => `${a.id} (http ${a.status}${a.error ? ` ${brief(a.error, 60)}` : ''})`).join(', ')}`);

const blobStatus = (check, { requireMatch = true } = {}) => {
  if (check.unreachable) return STATUS.UNKNOWN;
  if (!check.readable || !check.identical) return STATUS.FAIL;
  if (check.matches === false) return STATUS.FAIL;
  if (check.matches === null) return requireMatch ? STATUS.UNKNOWN : STATUS.PASS;
  return STATUS.PASS;
};

async function tryDomain(ctx) {
  try {
    return await envelopeDomain(ctx.http, ctx.target, ctx.run);
  } catch (_error) {
    return null;
  }
}

// A committed binary write: its record on every member names the written bytes (the blob id of its
// file/jcr:content/jcr:data), and those bytes come back identical from every member. Returns { blobId, ok }.
async function checkWrittenBinary(ctx, { bytes, label, row, scenarioId }) {
  const visible = await waitPresentEverywhere(ctx.http, ctx.target, row.storagePath, { deadlineMs: ctx.convergenceMs });
  await ctx.run.writeJson(`reads/${scenarioId}-${label}.json`, { reads: visible.reads, storagePath: row.storagePath });
  const ids = visible.reads.map((read) => blobIdOf(read.properties?.[FILE_DATA]));
  const blobId = ids[0];
  const strict = compareAcrossNodes(visible.reads);
  const named = visible.present && ids.every((id) => id && id === blobId) && blobIdNames(blobId, bytes);
  ctx.run.assert({
    assertionId: `${label}.blob-id`, evidence: `reads/${scenarioId}-${label}.json`,
    expected: `present on all ${ctx.target.size} members, identical, with one ${FILE_DATA} blob id naming the written ${bytes.length} bytes`,
    observed: !visible.present ? `missing on ${visible.reads.filter((read) => read.status !== 200).map((read) => read.id).join(',')}`
      : `blob id ${[...new Set(ids)].join(' | ')}${strict.equal ? '' : `; differing ${strict.differing.map((d) => d.name).join(',')}`}`,
    scenarioId, status: pass(named && strict.equal),
  });
  if (!visible.present || !blobId) return { blobId, ok: false };
  const check = await blobEverywhere(ctx.http, ctx.target.nodes, blobId, { bytes });
  await ctx.run.writeJson(`binaries/${scenarioId}-${label}.json`, check);
  ctx.run.assert({
    assertionId: `${label}.bytes`, evidence: `binaries/${scenarioId}-${label}.json`,
    expected: `the ${bytes.length} bytes read back from every member (GET /api/blob) equal the written bytes (sha256 and length)`,
    observed: describeBlob(check), scenarioId, status: blobStatus(check),
  });
  return { blobId, ok: blobStatus(check) === STATUS.PASS && named };
}

// ---------------------------------------------------------------------------------------
// F1-06 binary content convergence (class B)

export async function binaryConvergence(base, params) {
  const ctx = { ...base, convergenceMs: Number(params.convergenceSeconds ?? 60) * 1_000, terminalMs: Number(params.terminalSeconds ?? 90) * 1_000 };
  const { http, run, target } = ctx;
  const scenarioId = 'F1-06';
  const pre = await gateSettled(ctx, scenarioId, 'before');
  if (!pre.settled) return;

  const signer = harnessSigner(`${ctx.seed}/F1-06`);
  const organization = `Harness${randomBytes(3).toString('hex')}`;
  const registration = await registerWallet(http, target, run, signer);
  run.assert({
    assertionId: 'wallet-registered', evidence: 'ledger.ndjson', expected: 'register-client 2xx',
    observed: `http ${registration.httpStatus}`, scenarioId, status: registration.httpStatus === 0 ? STATUS.UNKNOWN : pass(registration.httpStatus >= 200 && registration.httpStatus < 300),
  });

  const domain = await tryDomain(ctx);
  run.assert({
    assertionId: 'envelope.available', expected: 'the cluster publishes envelopeDomain, so envelope binaries are written too', kind: 'diagnostic',
    observed: domain ? 'published' : 'not published: envelope cases skipped', scenarioId, status: pass(Boolean(domain)),
  });
  const sizes = [Number(params.smallBytes ?? 64), Number(params.largeBytes ?? 6_144)];
  const cases = [];
  for (const signing of [SIGNING.LEGACY, SIGNING.ENVELOPE]) {
    for (const size of sizes) cases.push({ bytes: randomBytes(size), label: `${signing}-${size}`, signing });
  }

  const written = [];
  for (const testCase of cases) {
    if (testCase.signing === SIGNING.ENVELOPE && !domain) continue;
    await run.event('scenario.start', { label: testCase.label, scenarioId });
    const message = `oak harness F1-06 ${testCase.label} ${run.id}`;
    const { file, form } = await signedWriteForm(http, target, run, { binary: testCase.bytes, message, organization, signer, signing: testCase.signing });
    const row = await submitForm(http, target, run, { endpoint: WRITE, file, form, kind: 'write', record: { case: testCase.label, message, organization } });
    if (testCase.signing === SIGNING.LEGACY && row.httpStatus === 400 && (row.errorCode === 'envelope_required' || /envelope_required/.test(row.body))) {
      run.assert({
        assertionId: `${testCase.label}.refused-by-policy`, expected: 'legacy binaries are written while admission.envelope is both', kind: 'diagnostic',
        note: 'the cluster requires envelopes; legacy cases are skipped', observed: answer(row), scenarioId, status: STATUS.FAIL,
      });
      continue;
    }
    run.assert({
      assertionId: `${testCase.label}.accepted`, evidence: 'ledger.ndjson', expected: 'HTTP 202 with operationId and storagePath (multipart file part)',
      observed: `${answer(row)} path=${row.storagePath ?? '-'}`, scenarioId,
      status: row.httpStatus === 0 ? STATUS.UNKNOWN : pass(isAccepted(row) && Boolean(row.storagePath)),
    });
    if (!isAccepted(row) || !row.storagePath) continue;
    const verdict = await reconcile(http, target, run, row.operationId, { deadlineMs: ctx.terminalMs });
    run.assert({
      assertionId: `${testCase.label}.terminal`, evidence: 'timeline.ndjson', expected: `COMMITTED within ${ctx.terminalMs / 1_000}s`,
      observed: `${verdict.outcome}${verdict.reason ? ` (${verdict.reason})` : ''}`, scenarioId,
      status: verdict.outcome === OUTCOME.UNKNOWN ? STATUS.UNKNOWN : pass(verdict.outcome === OUTCOME.COMMITTED),
    });
    if (verdict.outcome !== OUTCOME.COMMITTED) continue;
    const result = await checkWrittenBinary(ctx, { bytes: testCase.bytes, label: testCase.label, row, scenarioId });
    if (result.blobId) {
      const form = blobIdExpectation(result.blobId).form;
      run.assert({
        assertionId: `${testCase.label}.id-form`, expected: testCase.bytes.length > 4_096 ? 'a >4 KiB binary lives in the blob store (sha256 id)' : 'recorded: inlined (0x…) or blob store (sha256)',
        kind: 'diagnostic', observed: `${form} (${result.blobId.slice(0, 24)}…)`, scenarioId, status: testCase.bytes.length > 4_096 ? pass(form === 'sha256') : STATUS.PASS,
      });
    }
    written.push({ ...result, label: testCase.label, signing: testCase.signing, size: testCase.bytes.length });
  }
  const sizesWritten = new Set(written.map((entry) => entry.size));
  run.assert({
    assertionId: 'cases.written', evidence: 'ledger.ndjson', expected: `binaries of ${sizes.join(' and ')} bytes committed (every signing mode the cluster admits)`,
    observed: written.map((entry) => entry.label).join(', ') || 'none', scenarioId, status: pass(sizes.every((size) => sizesWritten.has(size))),
  });

  // Store-wide: the strict digest, then every external binary any export references, byte for byte.
  const digest = await digestGate(ctx, scenarioId, 'converged');
  const good = (digest?.results ?? []).filter((result) => result.ok && result.export);
  if (!good.length) {
    run.assert({
      assertionId: 'store.bytes', expected: 'every external binary in the store readable on every member with identical bytes',
      observed: 'no export to enumerate binaries from', scenarioId, status: STATUS.UNKNOWN,
    });
    return;
  }
  const perMember = good.map((result) => ({ id: result.id, ids: exportedBlobIds(result.export).map((entry) => entry.blobId) }));
  const references = exportedBlobIds(good[0].export);
  const missingWritten = written.filter((entry) => entry.blobId && !perMember.every((member) => member.ids.includes(entry.blobId)));
  run.assert({
    assertionId: 'store.written-referenced', evidence: 'exports/', expected: 'each written blob id is referenced (contentIdentity) in every member\'s strict export', kind: 'diagnostic',
    observed: missingWritten.length ? `not referenced: ${missingWritten.map((entry) => entry.label).join(', ')}` : `${written.length}/${written.length}`,
    scenarioId, status: pass(missingWritten.length === 0),
  });
  const max = Number(params.maxStoreBinaries ?? 100);
  const checked = references.slice(0, max);
  const checks = [];
  for (const reference of checked) checks.push({ ...(await blobEverywhere(http, target.nodes, reference.blobId)), paths: reference.paths });
  await run.writeJson('binaries/store.json', { checked: checks, total: references.length, unreadableInExport: good.map((result) => ({ count: result.export.unreadableBinaries?.length ?? 0, id: result.id })) });
  const bad = checks.filter((check) => blobStatus(check, { requireMatch: false }) !== STATUS.PASS);
  run.assert({
    assertionId: 'store.bytes', evidence: 'binaries/store.json',
    expected: 'every external binary the strict export references is readable on every member, with identical bytes that match its blob id',
    note: references.length > max ? `capped at ${max} of ${references.length} (maxStoreBinaries)` : '',
    observed: `${checks.length - bad.length}/${checks.length} verified${bad.length ? `; ${brief(bad.map((check) => `${check.blobId.slice(0, 16)}…: ${describeBlob(check)}`))}` : ''}`,
    scenarioId, status: checks.length === 0 ? STATUS.UNKNOWN : (bad.some((check) => check.unreachable) ? STATUS.UNKNOWN : pass(bad.length === 0)),
  });
  run.assert({
    assertionId: 'store.capped', expected: `at most ${max} store binaries fetched`, kind: 'diagnostic',
    observed: `${references.length} referenced`, scenarioId, status: pass(references.length <= max),
  });
}

// ---------------------------------------------------------------------------------------
// F1-03 follower redirect + deletes (single, subtree, namespace) and binaries under a follower KILL

// The wallet's namespace root: the storage path is <root>/<organization>/content/<collection>/<name>.
export function namespaceRootOf(storagePath, organization) {
  const suffix = `/${organization}/content`;
  const contentRoot = contentRootOf(storagePath);
  return contentRoot.endsWith(suffix) && contentRoot.length > suffix.length ? contentRoot.slice(0, -suffix.length) : null;
}

function sameLeader(location, leaderUrl, route) {
  try {
    const url = new URL(location);
    return normalizeNodeUrl(`${url.protocol}//${url.host}`) === normalizeNodeUrl(leaderUrl) && url.pathname === route;
  } catch (_error) {
    return false;
  }
}

async function redirectContract(ctx, { form, leader, route, follower, label }) {
  const response = await ctx.http.request(`${follower.url}${route}`, { followRedirects: false, form, method: 'POST', timeout: 10_000 });
  await ctx.run.appendLedger({
    body: String(response.text ?? '').slice(0, 500), case: `F1-03 ${label}`, httpStatus: response.status, kind: route === WRITE ? 'write' : 'delete',
    location: response.location ?? null, proposalId: form.proposalId, sentTo: follower.url, signature: form.signature, wallet: form.walletAddress,
  });
  const redirected = (response.status === 307 || response.status === 308) && sameLeader(response.location, leader.url, route);
  ctx.run.assert({
    assertionId: `redirect.${label}.member-${follower.id}`, evidence: 'ledger.ndjson',
    expected: `POST ${route} to follower ${follower.id} answers 307/308 with Location ${leader.url}${route} (not followed)`,
    observed: `http ${response.status} Location ${response.location ?? '-'}`, scenarioId: 'F1-03', status: response.status === 0 ? STATUS.UNKNOWN : pass(redirected),
  });
  ctx.run.assert({
    assertionId: `redirect.${label}.member-${follower.id}.body`, expected: 'body code wrong_leader naming the current leader', kind: 'diagnostic',
    observed: `code ${response.json?.code ?? '-'} currentLeader ${response.json?.currentLeader ?? '-'}`, scenarioId: 'F1-03',
    status: pass(response.json?.code === 'wrong_leader' && normalizeNodeUrl(response.json?.currentLeader) === normalizeNodeUrl(leader.url)),
  });
  return { location: response.location ?? null, redirected };
}

async function noOperation(ctx, leader, proposalId, label) {
  const status = await ctx.http.request(`${leader.url}/v1/ops/operations/${encodeURIComponent(proposalId)}`);
  ctx.run.assert({
    assertionId: `redirect.${label}.no-operation`, evidence: 'timeline.ndjson', expected: 'a redirected request creates no operation (leader ops 404)',
    observed: `http ${status.status}${status.json?.state ? ` state ${status.json.state}` : ''}`, scenarioId: 'F1-03',
    status: status.status === 0 ? STATUS.UNKNOWN : pass(status.status === 404),
  });
}

export async function redirectAndDeletesUnderFault(base, params) {
  const ctx = context(base, params);
  const { http, run, target } = ctx;
  const all = target.nodes.map((node) => node.id);
  const pre = await gateSettled(ctx, 'F1-03', 'before');
  if (!pre.settled) return;
  const leader = pre.leader;
  const followers = target.nodes.filter((node) => node.id !== leader.id);

  const signer = harnessSigner(`${ctx.seed}/D7`);
  const nsSigner = harnessSigner(`${ctx.seed}/D7-namespace`);
  const organization = `Harness${randomBytes(3).toString('hex')}`;
  const subtreeOrg = `${organization}Sub`;
  const nsOrg = `${organization}Ns`;
  for (const [who, wallet] of [['main', signer], ['namespace', nsSigner]]) {
    const registration = await registerWallet(http, target, run, wallet);
    run.assert({
      assertionId: `wallet-registered.${who}`, evidence: 'ledger.ndjson', expected: 'register-client 2xx on every member',
      observed: `http ${registration.httpStatus}`, scenarioId: 'F1-03', status: registration.httpStatus === 0 ? STATUS.UNKNOWN : pass(registration.httpStatus >= 200 && registration.httpStatus < 300),
    });
  }

  // F1-03: a write to each follower is redirected, not followed; it creates no operation; resent once
  // to the Location it commits exactly once.
  const message = `oak harness F1-03 redirect ${run.id}`;
  const { form } = await signedWriteForm(http, target, run, { message, organization, signer });
  const redirects = [];
  for (const follower of followers) redirects.push(await redirectContract(ctx, { follower, form, label: 'write', leader, route: WRITE }));
  await noOperation(ctx, leader, form.proposalId, 'write');
  const location = redirects.find((entry) => entry.redirected)?.location;
  let redirectedRow = null;
  if (location) {
    const leaderUrl = new URL(location).origin;
    const row = await submitForm(http, target, run, { endpoint: WRITE, form, kind: 'write', leaderUrl, record: { case: 'F1-03 follow', message, organization } });
    const verdict = row.operationId ? await reconcile(http, target, run, row.operationId, { deadlineMs: ctx.terminalMs }) : null;
    const counts = verdict?.outcome === OUTCOME.COMMITTED ? await (async () => {
      await waitPresentEverywhere(http, target, row.storagePath, { deadlineMs: ctx.convergenceMs });
      return copiesOf(ctx, row, all);
    })() : [];
    run.assert({
      assertionId: 'redirect.followed-once', evidence: 'ledger.ndjson', expected: 'the same form resent to the Location commits, and exactly one node exists for it on every member',
      observed: `${answer(row)} → ${verdict?.outcome ?? '-'}; copies ${counts.map((count) => count ?? '?').join(',') || '-'}`, scenarioId: 'F1-03',
      status: !verdict || verdict.outcome === OUTCOME.UNKNOWN || counts.includes(null) ? STATUS.UNKNOWN : pass(verdict.outcome === OUTCOME.COMMITTED && counts.every((count) => count === 1)),
    });
    if (verdict?.outcome === OUTCOME.COMMITTED) {
      redirectedRow = row;
      const del = await signedDeleteForm(http, target, run, { contentPath: row.storagePath, signer });
      await redirectContract(ctx, { follower: followers[0], form: del, label: 'delete', leader, route: DELETE });
      await noOperation(ctx, leader, del.proposalId, 'delete');
    }
  }

  // Setup, committed with every member up: single delete victims, a subtree, a second wallet's namespace.
  const victims = await commitWrites(ctx, { count: Number(params.victims ?? 2), label: 'setup-victims', organization, scenarioId: 'F1-02', signer, visibleOn: all });
  const subtree = await commitWrites(ctx, { count: Number(params.subtreeWrites ?? 3), label: 'setup-subtree', organization: subtreeOrg, scenarioId: 'F1-02', signer, visibleOn: all });
  const namespace = await commitWrites(ctx, { count: Number(params.namespaceWrites ?? 2), label: 'setup-namespace', organization: nsOrg, scenarioId: 'F1-02', signer: nsSigner, visibleOn: all });
  const mainRoot = subtree[0] ? namespaceRootOf(subtree[0].storagePath, subtreeOrg) : null;
  const subtreeRoot = mainRoot ? `${mainRoot}/${subtreeOrg}` : null;
  const namespaceRoot = namespace[0] ? namespaceRootOf(namespace[0].storagePath, nsOrg) : null;
  if (!victims.length || !subtreeRoot || !namespaceRoot) return;

  // The fault: one follower SIGKILLed, then the interleaved burst at the leader.
  const domain = await tryDomain(ctx);
  const signing = domain ? SIGNING.ENVELOPE : (target.signing ?? SIGNING.LEGACY);
  run.assert({
    assertionId: 'under-fault.envelope', expected: 'deletes and binary writes under the fault are signed as envelopes', kind: 'diagnostic',
    observed: domain ? 'envelope' : `${signing}: the cluster publishes no envelopeDomain`, scenarioId: 'S3-02', status: pass(Boolean(domain)),
  });
  const victim = followers[0].id;
  const survivors = all.filter((id) => id !== victim);
  if (!(await injectStop(ctx, 'S3-02', victim, 'kill'))) return;
  const during = await gateSettled(ctx, 'S3-02', 'majority', { deadlineMs: 30_000, members: survivors });
  if (!during.settled) {
    await restartMember(ctx, 'S3-02', victim);
    return;
  }
  const small = randomBytes(Number(params.smallBytes ?? 64));
  const large = randomBytes(Number(params.largeBytes ?? 6_144));
  const plan = [
    { bytes: small, kind: 'binary', label: 'binary-small' },
    { kind: 'delete', label: 'delete-0', path: victims[0].storagePath, signer },
    { bytes: large, kind: 'binary', label: 'binary-large' },
    ...(victims[1] ? [{ kind: 'delete', label: 'delete-1', path: victims[1].storagePath, signer }] : []),
    { kind: 'delete', label: 'delete-subtree', path: subtreeRoot, signer },
    { kind: 'delete', label: 'delete-namespace', path: namespaceRoot, signer: nsSigner },
  ];
  const leaderUrl = during.leader.url;
  const built = await Promise.all(plan.map(async (step) => (step.kind === 'binary'
    ? { ...step, ...(await signedWriteForm(http, target, run, { binary: step.bytes, message: `oak harness S3-02 ${step.label} ${run.id}`, organization, signer, signing })) }
    : { ...step, form: await signedDeleteForm(http, target, run, { contentPath: step.path, signer: step.signer, signing }) })));
  const rows = await Promise.all(built.map((step) => submitForm(http, target, run, {
    endpoint: step.kind === 'binary' ? WRITE : DELETE, file: step.file, form: step.form, kind: step.kind === 'binary' ? 'write' : 'delete', leaderUrl,
    record: step.kind === 'binary' ? { case: step.label, message: step.form.message, organization } : { case: step.label, storagePath: step.path },
  })));
  await run.event('scenario.burst', { statuses: rows.map((row, index) => `${plan[index].label}:${row.httpStatus}`) });
  const refused = rows.filter((row) => !isAccepted(row));
  run.assert({
    assertionId: 'under-fault.accepted', evidence: 'ledger.ndjson', expected: `all ${rows.length} interleaved operations accepted (202) by the leader of the majority`,
    observed: `${rows.length - refused.length}/${rows.length}${refused.length ? `; ${brief(refused.map((row) => `${row.case} ${answer(row)}`))}` : ''}`,
    scenarioId: 'S3-02', status: refused.some((row) => row.httpStatus === 0) ? STATUS.UNKNOWN : pass(refused.length === 0),
  });
  const verdicts = await Promise.all(rows.map((row) => (isAccepted(row) ? reconcile(http, target, run, row.operationId, { deadlineMs: ctx.terminalMs }) : null)));
  const outcomes = verdicts.map((verdict, index) => `${plan[index].label}:${verdict?.outcome ?? 'refused'}`);
  run.assert({
    assertionId: 'under-fault.terminal', evidence: 'timeline.ndjson', expected: `every accepted operation COMMITTED within ${ctx.terminalMs / 1_000}s`,
    observed: outcomes.join(' '), scenarioId: 'S3-02',
    status: verdicts.some((verdict) => verdict?.outcome === OUTCOME.UNKNOWN) ? STATUS.UNKNOWN
      : pass(verdicts.every((verdict) => verdict?.outcome === OUTCOME.COMMITTED)),
  });

  await restartMember(ctx, 'S3-02', victim);
  const post = await gateSettled(ctx, 'S3-02', 'after-recovery', { deadlineMs: ctx.recoveryMs });
  if (!post.settled) return;

  // Deleted: every victim, the subtree root and all it held, the namespace root and all it held.
  const gonePaths = [
    ...plan.filter((step, index) => step.kind === 'delete' && verdicts[index]?.outcome === OUTCOME.COMMITTED).map((step) => step.path),
  ];
  if (gonePaths.includes(subtreeRoot)) gonePaths.push(...subtree.map((row) => row.storagePath));
  if (gonePaths.includes(namespaceRoot)) gonePaths.push(...namespace.map((row) => row.storagePath));
  const gone = await Promise.all(gonePaths.map((storagePath) => waitAbsentEverywhere(http, target, storagePath, { deadlineMs: ctx.convergenceMs })));
  await run.writeJson('reads/F1-02-deleted.json', gonePaths.map((storagePath, index) => ({ storagePath, ...gone[index] })));
  const lingering = gonePaths.filter((_, index) => !gone[index].absent);
  const expectedGone = plan.filter((step) => step.kind === 'delete').length;
  run.assert({
    assertionId: 'deletes.absent-everywhere', evidence: 'reads/F1-02-deleted.json',
    expected: `the ${expectedGone} deleted nodes (single, subtree, namespace) and every node under them absent (404) on all ${all.length} members, the restarted follower included`,
    observed: `${gonePaths.length - lingering.length}/${gonePaths.length} absent${lingering.length ? `; still present: ${brief(lingering)}` : ''}`,
    scenarioId: 'F1-02', status: gonePaths.length < expectedGone ? STATUS.FAIL
      : (lingering.length === 0 ? STATUS.PASS : (gone.every((entry) => entry.absent || entry.unreachable) ? STATUS.UNKNOWN : STATUS.FAIL)),
  });
  if (redirectedRow) {
    const kept = await waitPresentEverywhere(http, target, redirectedRow.storagePath, { deadlineMs: 5_000 });
    run.assert({
      assertionId: 'deletes.siblings-kept', expected: 'a node beside the deleted subtree (same wallet, other organization) is still present on every member',
      observed: kept.present ? 'present' : `missing on ${kept.reads.filter((read) => read.status !== 200).map((read) => read.id).join(',')}`, scenarioId: 'F1-02', status: pass(kept.present),
    });
  }
  for (const [index, step] of plan.entries()) {
    if (step.kind !== 'binary' || verdicts[index]?.outcome !== OUTCOME.COMMITTED) continue;
    await checkWrittenBinary(ctx, { bytes: step.bytes, label: step.label, row: rows[index], scenarioId: 'F1-06' });
  }
  await digestGate(ctx, 'S3-02', 'after-recovery');
}

export const SCENARIOS = Object.freeze({
  'binary-convergence': binaryConvergence,
  'redirect-and-deletes-under-fault': redirectAndDeletesUnderFault,
});
