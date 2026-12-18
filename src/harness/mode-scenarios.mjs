// Payment-mode binding (gate D3, D4), class C, throwaway clusters only.
//
//   r6-upgrade-existing-store: a store written by an older jar (the operator names it: --older-jar or
//     OAK_UPGRADE_FROM_JAR; the cluster must have been launched with it) is stopped whole and relaunched
//     with the current jar through start-cluster.sh (never --fresh). On that first start every store binds
//     to the configured mode (<store>/payment-mode.properties: mode=mock, chainId=0), the content and the
//     strict digest are unchanged, and a new write commits and converges.
//   q4-mixed-payment-mode: one member launched in another payment mode (start-cluster.sh --fresh with
//     OAK_MIXED_MEMBER*, modes/mock/campaigns/README.md). With a mock leader the first replicated write
//     stops that member (the #37 mismatch reason in its log, the process gone or no longer a cluster
//     member), the mock members commit and converge, and the write is not applied on the stopped member
//     (read over HTTP if it still answers, else from its store on disk with the exporter's --store).

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { harnessSigner, OUTCOME, reconcile, registerWallet, submitDelete, submitWrite } from './client.mjs';
import { STATUS } from './evidence.mjs';
import {
  assertFidelity, commitWrites, context, digestGate, gateSettled, injectStop, logSince, logSize, resolveByState, restartMember, waitVisible,
} from './fault-scenarios.mjs';
import { waitMemberDown, waitSettled } from './faults.mjs';
import { readEverywhere } from './oracle.mjs';
import { launchedJarPath, processState } from './target.mjs';

const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const BINDING_FILE = 'payment-mode.properties';
const BOUND_LOG = /Store bound to payment mode (\w+) \(chain id (\d+)\)/;

function brief(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function sha256File(file) {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex');
  } catch (_error) {
    return null;
  }
}

// <store>/payment-mode.properties: { exists, mode, chainId, mtimeMs }.
export async function readBinding(storeDir) {
  const file = path.join(storeDir, BINDING_FILE);
  try {
    const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
    const fields = {};
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim() || /^\s*[#!]/.test(line)) continue;
      const match = /^\s*([^=:\s]+)\s*[=:]\s*(.*)$/.exec(line);
      if (match) fields[match[1]] = match[2].trim();
    }
    return { chainId: fields.chainId ?? null, exists: true, file, mode: fields.mode ?? null, mtimeMs: info.mtimeMs };
  } catch (error) {
    return { chainId: null, error: error.code ?? error.message, exists: false, file, mode: null, mtimeMs: null };
  }
}

// ---------------------------------------------------------------------------------------
// R6 store upgrade: older jar → full stop → current jar.

export async function upgradeExistingStore(base, params) {
  const ctx = context(base, params);
  const { http, run, target } = ctx;
  const scenarioId = 'R6-01u';
  const all = target.nodes.map((node) => node.id);
  const olderJar = path.resolve(String(base.inputs?.['older-jar'] ?? ''));
  const currentJar = path.resolve(String(base.inputs?.['current-jar'] ?? path.join(target.oakRoot, 'jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar')));
  const launched = launchedJarPath(target);
  const [olderSha, currentSha] = await Promise.all([sha256File(olderJar), sha256File(currentJar)]);

  // Preconditions: the cluster runs the older jar, and the current jar is another build.
  const runsOlder = launched.source === 'launch record' && path.resolve(launched.path) === olderJar && Boolean(olderSha)
    && (!launched.recordedSha256 || launched.recordedSha256 === olderSha);
  run.assert({
    assertionId: 'older-jar.running', evidence: 'manifest.json#target.launchRecord',
    expected: `the cluster was launched with the older jar ${olderJar} (OAK_CONSENSUS_JAR in its launch record)`,
    note: 'launch the throwaway cluster with OAK_CONSENSUS_JAR=<older jar> start-cluster.sh --fresh first',
    observed: `${launched.path} (${launched.source}); older jar sha256 ${olderSha?.slice(0, 12) ?? 'unreadable'}…`, scenarioId, status: pass(runsOlder),
  });
  run.assert({
    assertionId: 'current-jar.differs', expected: `the current jar ${currentJar} exists and is another build than the older jar`,
    observed: `current sha256 ${currentSha?.slice(0, 12) ?? 'unreadable'}…, older ${olderSha?.slice(0, 12) ?? '?'}…`, scenarioId,
    status: pass(Boolean(currentSha) && Boolean(olderSha) && currentSha !== olderSha),
  });
  if (!runsOlder || !currentSha || currentSha === olderSha) return;
  const pre = await gateSettled(ctx, scenarioId, 'before-upgrade');
  if (!pre.settled) return;

  const bindingsBefore = await Promise.all(target.nodes.map((node) => readBinding(node.storeDir)));
  run.assert({
    assertionId: 'binding.absent-before', evidence: 'timeline.ndjson', expected: `no store has ${BINDING_FILE} while the older jar runs (it predates the binding)`,
    note: 'present: the older jar already binds stores, so the first binding is not exercised; pick a jar from before the binding',
    observed: bindingsBefore.map((binding, id) => `${id}:${binding.exists ? `present (${binding.mode}/${binding.chainId})` : 'absent'}`).join(' '),
    scenarioId, status: pass(bindingsBefore.every((binding) => !binding.exists)),
  });

  // Content written by the older jar: writes and one delete.
  const signer = harnessSigner(`${ctx.seed}/${scenarioId}`);
  const organization = `Harness${Date.now().toString(36)}`;
  await registerWallet(http, target, run, signer);
  const rows = await commitWrites(ctx, { count: Number(params.writes ?? 3), label: 'before-upgrade', organization, scenarioId, signer, visibleOn: all });
  let deleted = null;
  if (rows.length > 1) {
    deleted = rows.pop();
    const del = await submitDelete(http, target, run, { contentPath: deleted.storagePath, signer });
    const verdict = del.operationId ? await reconcile(http, target, run, del.operationId, { deadlineMs: ctx.terminalMs }) : null;
    run.assert({
      assertionId: 'delete.committed', evidence: 'ledger.ndjson', expected: 'one signed delete COMMITTED by the older jar',
      observed: `http ${del.httpStatus} → ${verdict?.outcome ?? '-'}`, scenarioId, status: verdict ? pass(verdict.outcome === OUTCOME.COMMITTED) : STATUS.FAIL,
    });
  }
  const exporterJar = params.exporterJar === 'older' ? olderJar : currentJar;
  const before = await digestGate(ctx, scenarioId, 'before-upgrade', { jar: exporterJar });

  // Full stop, then the current jar through start-cluster.sh (kept stores).
  for (const id of [...all].reverse()) await ctx.faults.member('stop', id);
  const downs = await Promise.all(all.map((id) => waitMemberDown(http, target.nodes[id], { deadlineMs: 60_000 })));
  run.assert({
    assertionId: 'all-down', expected: `all ${all.length} members stopped by SIGTERM`, observed: downs.map((down, id) => `${id}:${down.down}`).join(' '),
    scenarioId, status: pass(downs.every((down) => down.down)),
  });
  if (!downs.every((down) => down.down)) return;
  const offsets = await Promise.all(all.map((id) => logSize(ctx, id)));
  const relaunchedAt = Date.now();
  const relaunch = await ctx.faults.relaunch({ jar: currentJar, waitSeconds: Number(params.recoverySeconds ?? 180) });
  run.assert({
    assertionId: 'relaunch', evidence: 'timeline.ndjson', expected: 'start-cluster.sh (no --fresh) relaunches the stores with the current jar',
    observed: `exit ${relaunch.exitCode}${relaunch.exitCode ? `; ${brief(relaunch.stdout || relaunch.stderr, 200)}` : ''}`, scenarioId, status: pass(relaunch.exitCode === 0),
  });
  const post = await gateSettled(ctx, scenarioId, 'after-upgrade', { deadlineMs: ctx.recoveryMs });
  if (!post.settled) return;

  // The first start of the current jar binds every store to the configured mode.
  const bindings = await Promise.all(target.nodes.map((node) => readBinding(node.storeDir)));
  const logs = await Promise.all(all.map((id, index) => logSince(ctx, id, offsets[index])));
  const bound = bindings.map((binding, index) => {
    const logged = BOUND_LOG.exec(logs[index]);
    return { file: binding, logged: logged ? { chainId: logged[2], mode: logged[1] } : null };
  });
  await run.writeJson('binding.json', { after: bound, before: bindingsBefore });
  run.assert({
    assertionId: 'binding.mock', evidence: 'binding.json', expected: `every store has ${BINDING_FILE} with mode=mock and chainId=0 after the first start of the current jar`,
    observed: bound.map((entry, id) => `${id}:${entry.file.exists ? `${entry.file.mode}/${entry.file.chainId}` : 'absent'}`).join(' '), scenarioId,
    status: pass(bound.every((entry) => entry.file.exists && entry.file.mode === 'mock' && entry.file.chainId === '0')),
  });
  run.assert({
    assertionId: 'binding.on-first-start', evidence: 'binding.json', kind: 'diagnostic',
    expected: 'the binding was written by this start (log "Store bound to payment mode mock (chain id 0)", file newer than the relaunch)',
    observed: bound.map((entry, id) => `${id}:${entry.logged ? `${entry.logged.mode}/${entry.logged.chainId}` : 'no log line'}${entry.file.mtimeMs ? ` mtime ${entry.file.mtimeMs >= relaunchedAt - 1_000 ? 'new' : 'OLD'}` : ''}`).join(' '),
    scenarioId, status: pass(bound.every((entry) => entry.logged?.mode === 'mock' && entry.file.mtimeMs >= relaunchedAt - 1_000)),
  });
  const configs = await Promise.all(target.nodes.map((node) => http.request(`${node.url}/v1/blockchain/config`)));
  run.assert({
    assertionId: 'config.mock', expected: 'GET /v1/blockchain/config says mode mock, chainId 0 and settlement simulated on every member',
    observed: configs.map((response, id) => `${id}:${response.status}/${response.json?.mode ?? '-'}/${response.json?.chainId ?? '-'}/${response.json?.settlement ?? '-'}`).join(' '), scenarioId,
    status: configs.some((response) => response.status === 0) ? STATUS.UNKNOWN
      : pass(configs.every((response) => response.status === 200 && response.json?.mode === 'mock' && Number(response.json?.chainId) === 0 && response.json?.settlement === 'simulated')),
  });

  // Content and digest unchanged; then a new write commits and converges.
  await assertFidelity(ctx, { label: 'after-upgrade', members: all, rows, scenarioId, signer });
  if (deleted) {
    const [state] = await resolveByState(ctx, [deleted], all, 5_000);
    run.assert({
      assertionId: 'delete.survives', expected: 'the node deleted under the older jar is absent on every member after the upgrade',
      observed: state.state, scenarioId, status: state.state === 'UNREADABLE' ? STATUS.UNKNOWN : pass(state.state === 'ABSENT'),
    });
  }
  const after = await digestGate(ctx, scenarioId, 'after-upgrade', { jar: exporterJar });
  const digestOf = (comparison) => (comparison && !comparison.unknown.length && comparison.equal ? Object.values(comparison.digests)[0] : null);
  const [beforeDigest, afterDigest] = [digestOf(before), digestOf(after)];
  run.assert({
    assertionId: 'digest.unchanged-by-upgrade', evidence: 'exports/', expected: 'the strict state digest after the upgrade equals the digest before it',
    observed: beforeDigest && afterDigest ? (beforeDigest === afterDigest ? `identical ${afterDigest.slice(0, 16)}…` : `${beforeDigest.slice(0, 16)}… → ${afterDigest.slice(0, 16)}…`) : 'a digest is missing',
    scenarioId, status: beforeDigest && afterDigest ? pass(beforeDigest === afterDigest) : STATUS.UNKNOWN,
  });
  await commitWrites(ctx, { count: 1, label: 'after-upgrade-write', organization, scenarioId, signer, visibleOn: all });
  await digestGate(ctx, scenarioId, 'converged', { jar: exporterJar });
}

// ---------------------------------------------------------------------------------------
// Q4 mixed payment mode: one member in another mode.

const MISMATCH = /runs in payment mode '([^']+)' but the .*? was admitted in mode '([^']+)'/;

// The node at `nodePath` in an export of '/', or null.
export function exportedNodeAt(exportJson, nodePath) {
  let node = exportJson?.trees?.['/'] ?? null;
  for (const name of String(nodePath).split('/').filter(Boolean)) {
    node = node?.children?.find((child) => child.name === name) ?? null;
    if (!node) return null;
  }
  return node;
}

async function memberView(ctx, node) {
  const [proc, health] = await Promise.all([processState(node), ctx.http.request(`${node.url}/health`, { timeout: 2_000 })]);
  const alive = proc.pid ? await isAlive(proc.pid) : false;
  return { alive, pid: proc.pid, role: String(health.json?.currentRole ?? '').toUpperCase() || null, status: health.status };
}

async function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

export async function mixedPaymentMode(base, params) {
  const ctx = context(base, params);
  const { http, run, target } = ctx;
  const scenarioId = 'Q4-MODE';
  const all = target.nodes.map((node) => node.id);
  const launch = target.launch ?? {};
  const mixedId = launch.OAK_MIXED_MEMBER === undefined || launch.OAK_MIXED_MEMBER === '' ? NaN : Number(launch.OAK_MIXED_MEMBER);
  const mixedMode = launch.OAK_MIXED_MEMBER_MODE ?? null;
  const clusterMode = launch.OAK_BLOCKCHAIN_MODE || 'mock';
  const launchedMixed = Number.isInteger(mixedId) && all.includes(mixedId) && Boolean(mixedMode) && mixedMode !== clusterMode;
  run.assert({
    assertionId: 'launch.mixed-member', evidence: 'manifest.json#target.launchRecord',
    expected: `the launch record names one member in another payment mode than ${clusterMode} (OAK_MIXED_MEMBER, OAK_MIXED_MEMBER_MODE)`,
    note: 'launch with OAK_MIXED_MEMBER=<id> OAK_MIXED_MEMBER_MODE=local OAK_MIXED_MEMBER_RPC_URL=… OAK_MIXED_MEMBER_CONTRACT_ADDRESS=… start-cluster.sh --fresh',
    observed: `member ${launch.OAK_MIXED_MEMBER ?? '-'} mode ${mixedMode ?? '-'} (cluster ${clusterMode})`, scenarioId, status: pass(launchedMixed),
  });
  if (!launchedMixed) return;
  const mockMembers = all.filter((id) => id !== mixedId);
  const mixedNode = target.nodes[mixedId];

  let settled = await gateSettled(ctx, scenarioId, 'before', { deadlineMs: Number(params.settleSeconds ?? 120) * 1_000 });
  if (!settled.settled) return;
  const configs = await Promise.all(target.nodes.map((node) => http.request(`${node.url}/v1/blockchain/config`)));
  await run.writeJson('config/blockchain.json', configs.map((response, id) => ({ id, json: response.json, status: response.status })));
  run.assert({
    assertionId: 'config.modes', evidence: 'config/blockchain.json',
    expected: `member ${mixedId} reports mode ${mixedMode} (settlement chain); the others mode ${clusterMode} (settlement simulated)`,
    observed: configs.map((response, id) => `${id}:${response.status}/${response.json?.mode ?? '-'}/${response.json?.settlement ?? '-'}`).join(' '), scenarioId,
    status: configs.some((response) => response.status === 0) ? STATUS.UNKNOWN : pass(configs.every((response, id) => response.status === 200
      && (id === mixedId ? response.json?.mode === mixedMode && response.json?.settlement === 'chain' : response.json?.mode === clusterMode && response.json?.settlement === 'simulated'))),
  });

  // A mock leader: a write the mixed member admitted would carry its mode and stop the mock members.
  if (settled.leader.id === mixedId) {
    await run.event('scenario.leader-off-mixed', { mixedId });
    if (!(await injectStop(ctx, scenarioId, mixedId, 'term'))) return;
    const election = await gateSettled(ctx, scenarioId, 'mock-leader', { deadlineMs: Number(params.electionSeconds ?? 90) * 1_000, members: mockMembers });
    await restartMember(ctx, scenarioId, mixedId);
    settled = await gateSettled(ctx, scenarioId, 'before-write', { deadlineMs: ctx.recoveryMs });
    if (!election.settled || !settled.settled) return;
  }
  run.assert({
    assertionId: 'leader.mock', expected: `the leader is a ${clusterMode} member before the write`, observed: `member ${settled.leader.id}`,
    scenarioId, status: pass(settled.leader.id !== mixedId),
  });
  if (settled.leader.id === mixedId) return;
  const before = await digestGate(ctx, scenarioId, 'before-write');

  // The first replicated write after the mixed member joined.
  const offset = await logSize(ctx, mixedId);
  const signer = harnessSigner(`${ctx.seed}/${scenarioId}`);
  const organization = `Harness${Date.now().toString(36)}`;
  await registerWallet(http, target, run, signer);
  const row = await submitWrite(http, target, run, { leaderUrl: settled.leader.url, message: `oak harness ${scenarioId} ${run.id}`, organization, signer });
  const accepted = (row.httpStatus === 200 || row.httpStatus === 202) && Boolean(row.operationId) && Boolean(row.storagePath);
  run.assert({
    assertionId: 'write.accepted', evidence: 'ledger.ndjson', expected: 'the mock leader accepts the write (202)',
    observed: `http ${row.httpStatus} path ${row.storagePath ?? '-'}`, scenarioId, status: row.httpStatus === 0 ? STATUS.UNKNOWN : pass(accepted),
  });
  if (!accepted) return;
  const verdict = await reconcile(http, target, run, row.operationId, { deadlineMs: ctx.terminalMs });
  run.assert({
    assertionId: 'write.committed', evidence: 'timeline.ndjson', expected: `COMMITTED by the ${mockMembers.length} ${clusterMode} members (a quorum)`,
    observed: `${verdict.outcome}${verdict.reason ? ` (${verdict.reason})` : ''}`, scenarioId,
    status: verdict.outcome === OUTCOME.UNKNOWN ? STATUS.UNKNOWN : pass(verdict.outcome === OUTCOME.COMMITTED),
  });

  // The mixed member stops: the reason in its log, and it is gone or no longer a cluster member.
  const deadline = Date.now() + Number(params.stopSeconds ?? 60) * 1_000;
  let reason = null;
  let view = null;
  do {
    const text = await logSince(ctx, mixedId, offset);
    const match = MISMATCH.exec(text);
    reason = match ? { admitted: match[2], line: match[0], member: match[1] } : null;
    view = await memberView(ctx, mixedNode);
    const stopped = !view.alive || view.status !== 200 || !['LEADER', 'FOLLOWER'].includes(view.role);
    if (reason && stopped) break;
    await sleep(1_000);
  } while (Date.now() <= deadline);
  await run.writeJson('mixed-member.json', { reason, view });
  run.assert({
    assertionId: 'mixed.stop-reason', evidence: `logs: validator-${mixedId}.log`,
    expected: `member ${mixedId}'s log names the mismatch: runs in payment mode '${mixedMode}' but … admitted in mode '${clusterMode}'`,
    observed: reason ? brief(reason.line, 220) : 'no mismatch line since the write', scenarioId,
    status: pass(Boolean(reason) && reason.member === mixedMode && reason.admitted === clusterMode),
  });
  const stopped = !view.alive || view.status !== 200 || !['LEADER', 'FOLLOWER'].includes(view.role);
  run.assert({
    assertionId: 'mixed.stopped', evidence: 'mixed-member.json', expected: `member ${mixedId} stops: its process exits, or it no longer serves as a cluster member`,
    observed: `process ${view.alive ? `alive (pid ${view.pid})` : 'gone'}; /health http ${view.status} role ${view.role ?? '-'}`, scenarioId, status: pass(stopped),
  });
  run.assert({
    assertionId: 'mixed.process-exited', expected: 'recorded: whether the JVM exits or keeps serving HTTP after the stop', kind: 'diagnostic',
    observed: view.alive ? 'still running' : 'exited', scenarioId, status: STATUS.PASS,
  });

  // The mock members commit and converge without it.
  const visible = await waitVisible(ctx, [row], mockMembers);
  if (visible.every(Boolean)) await assertFidelity(ctx, { label: 'mock-members', members: mockMembers, rows: [row], scenarioId, signer });
  else run.assert({ assertionId: 'mock-members.fidelity', expected: 'the write present on the mock members', observed: 'missing', scenarioId, status: STATUS.FAIL });
  await digestGate(ctx, scenarioId, 'mock-members', { members: mockMembers });

  run.assert({
    assertionId: 'cluster.left-stopped', expected: `throwaway: member ${mixedId} stays stopped (its store is bound to ${mixedMode}); relaunch the root with --fresh`,
    kind: 'diagnostic', observed: (await waitSettled(http, target, { deadlineMs: 0 })).settled ? 'settled' : 'not settled', scenarioId, status: STATUS.PASS,
  });

  // Nothing applied on the stopped member: over HTTP while it answers, else from its store on disk.
  const [read] = await readEverywhere(http, { ...target, nodes: [mixedNode] }, row.storagePath);
  if (read.status === 200 || read.status === 404) {
    run.assert({
      assertionId: 'mixed.not-applied', expected: `the write's node is absent (404) on member ${mixedId}`, observed: `http ${read.status} (over HTTP)`,
      scenarioId, status: pass(read.status === 404),
    });
    return;
  }
  const down = await waitMemberDown(http, mixedNode, { deadlineMs: 30_000 });
  let exporter;
  try {
    exporter = ctx.exporter ?? await import('./exporter.mjs');
  } catch (error) {
    exporter = null;
  }
  const offline = down.down && exporter?.exportNode
    ? await exporter.exportNode({ jar: launchedJarPath(target).path, paths: ['/'], store: mixedNode.storeDir })
    : { error: down.down ? 'exporter unavailable' : 'member still holds its port', ok: false };
  await run.writeJson(`exports/mixed-member-${mixedId}-offline.json`, offline.export ?? { error: offline.error });
  const present = offline.ok ? exportedNodeAt(offline.export, row.storagePath) : null;
  run.assert({
    assertionId: 'mixed.not-applied', evidence: `exports/mixed-member-${mixedId}-offline.json`,
    expected: `the write's node is absent from member ${mixedId}'s store (read from disk with the exporter's --store; the member serves no HTTP)`,
    observed: offline.ok ? (present ? 'PRESENT' : 'absent') : `offline export failed: ${offline.error}`, scenarioId,
    status: offline.ok ? pass(!present) : STATUS.UNKNOWN,
  });
  const beforeDigest = before && !before.unknown.length && before.equal ? Object.values(before.digests)[0] : null;
  run.assert({
    assertionId: 'mixed.state-before-write', evidence: `exports/mixed-member-${mixedId}-offline.json`, kind: 'diagnostic',
    expected: 'the stopped member\'s store equals the cluster state before the write (strict digest)',
    observed: offline.ok && beforeDigest ? (offline.export.canonicalSha256 === beforeDigest ? 'identical' : `${offline.export.canonicalSha256.slice(0, 16)}… vs ${beforeDigest.slice(0, 16)}…`) : 'no digest',
    scenarioId, status: offline.ok && beforeDigest ? pass(offline.export.canonicalSha256 === beforeDigest) : STATUS.UNKNOWN,
  });
}

export const SCENARIOS = Object.freeze({
  'mixed-payment-mode': mixedPaymentMode,
  'upgrade-existing-store': upgradeExistingStore,
});
