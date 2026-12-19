// Admission scenarios D2-D7 (campaigns f1-binary-convergence, r6-upgrade-existing-store,
// q4-mixed-payment-mode, s3-registration-after-failover, o2-settlement-label(-failover),
// f1-redirect-and-deletes-under-fault) against an in-memory three-member cluster. No socket is opened:
// fetch, the state exporter and the fault controller are fakes, and the fake ports (18690+) are outside
// every local cluster's range. Fault actions only flip the fake's member state and write pid files that
// name this test process.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { blobIdExpectation, blobIdNames, exportedBlobIds } from '../src/harness/blobs.mjs';
import { STATUS } from '../src/harness/evidence.mjs';
import { compareExports, EXPORT_FORMAT, exportNode } from '../src/harness/exporter.mjs';
import { hardhatConfigSource, parseDeployOutput, startHardhatChain } from '../src/harness/hardhat-chain.mjs';
import { formatSummary, listCampaigns, loadSuite, resolveInputs, runCampaign } from '../src/harness/index.mjs';
import { readBinding } from '../src/harness/mode-scenarios.mjs';
import { namespaceRootOf } from '../src/harness/binary-scenarios.mjs';
import { verifyEnvelopeForm } from '../src/tx.mjs';
import { recordNodes } from '../fixtures/fake-consensus-cluster.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_PORT = 18690;
const PORTS = [BASE_PORT, BASE_PORT + 2, BASE_PORT + 4];
const DOMAIN = Object.freeze({ name: 'Oak Chain', salt: `0x${'35'.repeat(32)}`, version: '1' });
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...headers }, status });
}

// ---------------------------------------------------------------------------------------
// The fake cluster

function fakeCluster(root, {
  corruptBlobOn = null, deleteKeepsChildren = false, domain = true, leader = 0, mixed = null, noRedirect = false,
  policy = 'both', recoverRegistration = true, replicatedLabel = 'simulated', bindOnRelaunch = true,
} = {}) {
  const state = { leader, up: new Set([0, 1, 2]) };
  const memory = [0, 1, 2].map(() => ({ proofs: new Set(), queue: new Set(), registered: new Set() }));
  const content = new Map();
  const blobs = new Map();
  const applied = new Map();
  const relaunches = [];
  let offline = null;
  let counter = 0;
  const pidFile = (id) => path.join(root, 'pids', `validator-${id}.pid`);
  const logFile = (id) => path.join(root, 'logs', `validator-${id}.log`);
  mkdirSync(path.join(root, 'pids'), { recursive: true });
  mkdirSync(path.join(root, 'logs'), { recursive: true });
  for (const id of [0, 1, 2]) {
    writeFileSync(pidFile(id), String(process.pid));
    appendFileSync(logFile(id), `boot validator-${id}\n`);
  }

  const modeOf = (id) => (mixed && mixed.id === id ? mixed.mode : 'mock');
  const elect = () => {
    const candidates = [...state.up].sort().filter((id) => modeOf(id) === 'mock');
    state.leader = candidates[0] ?? [...state.up].sort()[0] ?? null;
  };
  const down = (id) => {
    state.up.delete(id);
    memory[id] = { proofs: new Set(), queue: new Set(), registered: new Set() };
    rmSync(pidFile(id), { force: true });
    if (state.leader === id) elect();
  };
  const upMember = (id) => {
    state.up.add(id);
    writeFileSync(pidFile(id), String(process.pid));
    if (state.leader === null) elect();
  };
  const childrenOf = (prefix) => [...new Set([...content.keys()].filter((key) => key.startsWith(`${prefix}/`)).map((key) => key.slice(prefix.length + 1).split('/')[0]))].sort();

  async function readForm(init) {
    if (init.body instanceof FormData) {
      const fields = Object.fromEntries([...init.body.entries()].filter(([name]) => name !== 'file'));
      const file = init.body.get('file');
      return { binary: file ? Buffer.from(await file.arrayBuffer()) : null, fields, mime: file?.type ?? null };
    }
    return { binary: null, fields: Object.fromEntries(new URLSearchParams(String(init.body))), mime: null };
  }
  const refuse = (status, code) => json({ code, error: code, success: false }, status);
  // A member recovers a registration from the wallet's root (ServerContext: its jcr:created since genesis 2.4.0).
  const walletRoot = (wallet) => `/oak-chain/${wallet.slice(2, 4)}/${wallet.slice(4, 6)}/${wallet.slice(6, 8)}/${wallet}`;
  const registeredOn = (id, wallet) => memory[id].registered.has(wallet)
    || (recoverRegistration && [...content.keys()].some((key) => key.startsWith(`${walletRoot(wallet)}/`)));

  function admit(id, fields, binary) {
    const wallet = String(fields.walletAddress).toLowerCase();
    if (!registeredOn(id, wallet)) return { refusal: refuse(403, 'wallet_not_registered') };
    if (!fields.envelopeVersion) {
      if (policy === 'required') return { refusal: refuse(400, 'envelope_required') };
      return { proposalId: fields.proposalId, wallet };
    }
    const check = verifyEnvelopeForm(DOMAIN, fields, { binary: binary ?? undefined });
    if (check.error || !check.proposalIdMatches) return { refusal: refuse(400, 'proposal_id_mismatch') };
    if (!check.signerMatches) return { refusal: refuse(401, 'signature_invalid') };
    return { proposalId: check.digest, wallet };
  }

  // A committed write stops the mixed member, which never applies it (its store keeps the state before).
  function replicate(apply) {
    if (mixed && state.up.has(mixed.id) && mixed.stops !== false) {
      offline = new Map(content);
      appendFileSync(logFile(mixed.id), `ERROR MessageDispatcher - ❌ This member runs in payment mode '${mixed.mode}' but the write was admitted in mode 'mock'. A member never applies a command admitted under another payment mode, so it stops; run every member of the cluster in the same mode.\n`);
      down(mixed.id);
    }
    apply();
  }

  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const id = PORTS.indexOf(Number(target.port));
    if (id < 0 || !state.up.has(id)) throw new Error('connection refused');
    const isLeader = id === state.leader;
    const leaderUrl = `http://localhost:${PORTS[state.leader]}`;
    const route = target.pathname;
    if (route === '/health') return json({ clusterHealthy: true, currentRole: isLeader ? 'LEADER' : 'FOLLOWER' });
    if (route === '/v1/consensus/status') return json({ currentLeader: leaderUrl, currentRole: isLeader ? 'LEADER' : 'FOLLOWER' });
    if (route === '/v1/blockchain/config') {
      const mode = modeOf(id);
      return json({ chainId: mode === 'mock' ? 0 : 31337, ...(domain ? { envelopeDomain: DOMAIN } : {}), mode, settlement: mode === 'mock' ? 'simulated' : 'chain' });
    }
    if (route === '/v1/config') return json({ contractVersion: 'config.v1', pids: [{ attributes: [{ id: 'admission.envelope', value: policy }], pid: 'queue' }] });
    if (route === '/v1/register-client') {
      memory[id].registered.add(new URLSearchParams(String(init.body)).get('walletAddress').toLowerCase());
      return json({ status: 'registered' });
    }
    if (route === '/v1/propose-write' || route === '/v1/propose-delete') {
      if (!isLeader && !noRedirect) {
        return json({ code: 'wrong_leader', currentLeader: leaderUrl, redirectUrl: `${leaderUrl}${route}` }, 307, { location: `${leaderUrl}${route}` });
      }
      const { binary, fields, mime } = await readForm(init);
      const { proposalId, refusal, wallet } = admit(id, fields, binary);
      if (refusal) return refusal;
      if (applied.has(proposalId) || memory[id].queue.has(proposalId)) return refuse(409, 'duplicate_proposal');
      memory[id].queue.add(proposalId);
      memory[id].proofs.add(proposalId);
      if (route === '/v1/propose-delete') {
        const victim = fields.contentPath;
        replicate(() => {
          for (const key of [...content.keys()]) if (key === victim || (!deleteKeepsChildren && key.startsWith(`${victim}/`))) content.delete(key);
          applied.set(proposalId, { kind: 'DELETE', path: victim });
        });
        return json({ contentPath: victim, operationId: proposalId, proposalId, settlement: 'simulated', type: 'DELETE' }, 202);
      }
      counter += 1;
      const name = fields.createdAt ? `${fields.contentType}-${fields.createdAt}-${proposalId.slice(2, 10)}` : `${fields.contentType}-${Date.now()}${counter}-${proposalId.slice(2, 10)}`;
      const storagePath = `/oak-chain/${wallet.slice(2, 4)}/${wallet.slice(4, 6)}/${wallet.slice(6, 8)}/${wallet}/${fields.organization}/content/${fields.contentType}/${name}`;
      const file = binary?.length ? binary : null;
      const blobId = file && (file.length <= 4_096 ? `0x${file.toString('hex')}#${file.length}` : `${sha256(file)}#${file.length}`);
      if (file) blobs.set(blobId, file);
      const nodes = recordNodes(storagePath, { appliedAt: 1_700_000_000_000 + counter, blobId, fields, file, mimeType: mime, proposalId, wallet });
      replicate(() => {
        for (const [nodePath, props] of Object.entries(nodes)) content.set(nodePath, props);
        applied.set(proposalId, { kind: 'WRITE', path: storagePath });
      });
      return json({ operationId: proposalId, proposalId, settlement: 'simulated', storagePath }, 202);
    }
    if (route === '/api/explore') {
      const nodePath = target.searchParams.get('path');
      const children = childrenOf(nodePath);
      if (content.has(nodePath)) return json({ children, properties: content.get(nodePath) });
      return children.length ? json({ children, properties: {} }) : json({ error: 'Node not found' }, 404);
    }
    if (route.startsWith('/api/blob/')) {
      const wanted = route.slice('/api/blob/'.length);
      const entry = [...blobs.entries()].find(([blobId]) => blobId.split('#')[0] === wanted);
      if (!entry) return json({ code: 'blob_not_found' }, 404);
      const bytes = Buffer.from(entry[1]);
      if (corruptBlobOn === id) bytes[0] ^= 0xff;
      return new Response(bytes, { headers: { 'content-type': 'application/octet-stream' }, status: 200 });
    }
    const opId = decodeURIComponent(route.split('/')[route.startsWith('/v1/proposals/') ? 3 : 4] ?? '');
    if (route.startsWith('/v1/ops/operations/') || (route.startsWith('/v1/proposals/') && route.endsWith('/status'))) {
      if (memory[id].queue.has(opId) && applied.has(opId)) return json({ durabilityState: 'ACKED', settlement: 'simulated', sourceState: 'PROCESSED', state: route.endsWith('/status') ? 'PROCESSED' : 'COMMITTED' });
      if (applied.has(opId)) return json({ answeredFrom: 'replicated-state', ...(replicatedLabel ? { settlement: replicatedLabel } : {}), state: route.endsWith('/status') ? 'PROCESSED' : 'COMMITTED' });
      return json({ error: 'Operation not found' }, 404);
    }
    if (route.startsWith('/v1/settlement/proposals/')) {
      return memory[id].proofs.has(opId) ? json({ contractVersion: 'settlement.v1', proposalId: opId, settlement: 'simulated' }) : json({ error: 'Settlement details not found' }, 404);
    }
    if (route === '/v1/gc/status') return json({ binary: null, segment: null });
    return json({ error: 'not found' }, 404);
  };

  // Strict exports: every live member holds the shared content; binaries as external references.
  const treeOf = (map) => {
    const rootNode = { children: [], name: '', properties: [] };
    for (const [nodePath, props] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      let node = rootNode;
      for (const name of nodePath.split('/').filter(Boolean)) {
        let child = node.children.find((entry) => entry.name === name);
        if (!child) {
          child = { children: [], name, properties: [] };
          node.children.push(child);
        }
        node = child;
      }
      node.properties = Object.entries(props).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => (name === 'jcr:data'
        ? { array: false, name, type: 'BINARY', values: [{ contentIdentity: /, id=(.+)\]$/.exec(value)[1], inlined: false, segmentStored: false, unreadable: 'external blob' }] }
        : { array: false, name, type: 'STRING', values: [value] }));
    }
    return rootNode;
  };
  const exportOf = (map) => ({
    canonicalSha256: sha256(JSON.stringify([...map.entries()].sort(([a], [b]) => a.localeCompare(b)))), format: EXPORT_FORMAT, trees: { '/': treeOf(map) }, unreadableBinaries: [],
  });
  const exporter = {
    compareExports,
    exportEverywhere: async (scope) => scope.nodes.map((node) => (state.up.has(node.id)
      ? { export: exportOf(content), id: node.id, ok: true, url: node.url }
      : { error: 'connection refused', id: node.id, ok: false, url: node.url })),
    exportNode: async ({ store }) => ({ export: exportOf(offline ?? content), ok: true, store }),
  };

  const faults = () => ({
    async member(action, id) {
      if (action === 'start') upMember(id);
      else down(id);
      return { exitCode: 0, member: id, pidAfter: action === 'start' ? process.pid : null };
    },
    async relaunch({ jar }) {
      relaunches.push(jar);
      for (const id of [0, 1, 2]) {
        upMember(id);
        if (bindOnRelaunch) {
          mkdirSync(path.join(root, `validator-${id}`), { recursive: true });
          writeFileSync(path.join(root, `validator-${id}`, 'payment-mode.properties'), '#Payment mode this store was created under\nmode=mock\nchainId=0\n');
          appendFileSync(logFile(id), 'INFO PaymentModeBinding - Store bound to payment mode mock (chain id 0): …\n');
        }
      }
      elect();
      return { exitCode: 0, jar };
    },
  });
  return { applied, blobs, content, exporter, faults, fetchImpl, memory, relaunches, state };
}

async function withRoot(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oak-harness-w4-'));
  try {
    return await fn(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

async function run(root, cluster, campaign, { env: extraEnv = {}, options = {} } = {}) {
  const env = { CLUSTER_RUNTIME_ROOT: root, HOME: os.homedir(), OAK_VALIDATOR_HTTP_BASE_PORT: String(BASE_PORT), OPS_PROXY_PORT: '7', ...extraEnv };
  const result = await runCampaign(campaign, {
    'allow-class': 'B,C', 'convergence-seconds': '2', 'election-seconds': '5', 'recovery-seconds': '10', 'stable-seconds': '0', 'stop-seconds': '3', 'terminal-seconds': '3', ...options,
  }, { env, exporter: cluster.exporter, faults: cluster.faults, fetchImpl: cluster.fetchImpl, repoRoot });
  const tsv = await readFile(path.join(result.dir, 'assertions.tsv'), 'utf8');
  const rows = Object.fromEntries(tsv.trim().split('\n').slice(1).map((line) => {
    const cells = line.split('\t');
    return [`${cells[0]} ${cells[1]}`, cells[5]];
  }));
  const ledger = (await readFile(path.join(result.dir, 'ledger.ndjson'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { dir: result.dir, formatted: formatSummary(result, tsv), ledger, result, rows };
}

// ---------------------------------------------------------------------------------------
// Catalogue

test('the D2-D7 campaigns are registered with their risk classes, and the admission suite lists them', async () => {
  const byId = Object.fromEntries((await listCampaigns(repoRoot)).map((campaign) => [campaign.id, campaign]));
  const expected = {
    'f1-binary-convergence': ['B', 'binary-convergence'],
    'f1-redirect-and-deletes-under-fault': ['C', 'redirect-and-deletes-under-fault'],
    'o2-settlement-label': ['B', 'settlement-label'],
    'o2-settlement-label-failover': ['C', 'settlement-label'],
    'q4-mixed-payment-mode': ['C', 'mixed-payment-mode'],
    'r6-upgrade-existing-store': ['C', 'upgrade-existing-store'],
    's3-registration-after-failover': ['C', 'registration-after-failover'],
  };
  for (const [id, [riskClass, scenario]] of Object.entries(expected)) {
    assert.equal(byId[id]?.riskClass, riskClass, id);
    assert.equal(byId[id].scenario, scenario, id);
  }
  const { suite } = await loadSuite(repoRoot, 'admission');
  assert.ok(suite.campaigns.includes('d1-admission-envelope'));
  assert.ok(!suite.campaigns.includes('q4-mixed-payment-mode') && !suite.campaigns.includes('r6-upgrade-existing-store'), 'special launches stay out of the suite');
  const rebaseline = (await loadSuite(repoRoot, 'rebaseline')).suite;
  assert.equal(rebaseline.campaigns.length, 13, 'rebaseline unchanged');
});

test('blob ids: sha256 and inlined forms name their bytes; exports list external references', () => {
  const bytes = Buffer.from('hello binary');
  assert.equal(blobIdNames(`${sha256(bytes)}#${bytes.length}`, bytes), true);
  assert.equal(blobIdNames(`0x${bytes.toString('hex')}#${bytes.length}`, bytes), true);
  assert.equal(blobIdNames(`${sha256(bytes)}#${bytes.length + 1}`, bytes), false);
  assert.equal(blobIdExpectation('weird-id').form, 'unknown');
  const exported = {
    trees: { '/': { children: [{ children: [], name: 'a', properties: [{ name: 'jcr:data', values: [{ contentIdentity: 'ab#2', segmentStored: false }] }, { name: 'x', values: ['ab#2'] }] }], name: '', properties: [] } },
    unreadableBinaries: [{ contentIdentity: 'cd#3', path: '/b', property: 'jcr:data' }],
  };
  assert.deepEqual(exportedBlobIds(exported).map((entry) => [entry.blobId, entry.paths]), [['ab#2', ['/a/@jcr:data']], ['cd#3', ['/b/@jcr:data']]]);
  assert.equal(namespaceRootOf('/oak-chain/aa/bb/cc/0xabc/Org/content/page/page-1', 'Org'), '/oak-chain/aa/bb/cc/0xabc');
  assert.equal(namespaceRootOf('/oak-chain/aa/bb/cc/0xabc/Org/content/page-1', 'Org'), null, 'a pre-2.4.0 path has no collection');
});

test('campaign inputs: a missing required input refuses the run, optional ones pass through', () => {
  const campaign = { id: 'x', inputs: { 'older-jar': 'OAK_UPGRADE_FROM_JAR' }, optionalInputs: { 'current-jar': 'OAK_UPGRADE_TO_JAR' } };
  assert.throws(() => resolveInputs(campaign, {}, {}), /needs --older-jar \(or OAK_UPGRADE_FROM_JAR\); refusing/);
  assert.deepEqual(resolveInputs(campaign, {}, { OAK_UPGRADE_FROM_JAR: '/a.jar' }), { 'older-jar': '/a.jar' });
  assert.deepEqual(resolveInputs(campaign, { 'current-jar': '/b.jar', 'older-jar': '/c.jar' }, {}), { 'current-jar': '/b.jar', 'older-jar': '/c.jar' });
});

// ---------------------------------------------------------------------------------------
// D2 binary convergence

test('f1-binary-convergence: legacy and envelope binaries are byte-identical on every member', async () => withRoot(async (root) => {
  const cluster = fakeCluster(root);
  const { formatted, ledger, result, rows } = await run(root, cluster, 'f1-binary-convergence');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  for (const label of ['legacy-64', 'legacy-6144', 'envelope-64', 'envelope-6144']) {
    assert.equal(rows[`F1-06 ${label}.bytes`], 'PASS', label);
    assert.equal(rows[`F1-06 ${label}.blob-id`], 'PASS', label);
  }
  assert.equal(rows['F1-06 envelope-6144.id-form'], 'PASS', 'the large binary has a sha256 id');
  assert.equal(rows['F1-06 store.bytes'], 'PASS');
  assert.equal(cluster.blobs.size, 4);
  const uploads = ledger.filter((row) => row.upload);
  assert.deepEqual(uploads.map((row) => row.upload.size).sort((a, b) => a - b), [64, 64, 6144, 6144], 'binaries went as multipart file parts');
}));

test('f1-binary-convergence fails when one member serves other bytes than its blob id names', async () => withRoot(async (root) => {
  const { result, rows } = await run(root, fakeCluster(root, { corruptBlobOn: 1 }), 'f1-binary-convergence');
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['F1-06 legacy-6144.bytes'], 'FAIL');
  assert.equal(rows['F1-06 store.bytes'], 'FAIL');
  assert.equal(rows['F1-06 digest.converged'], 'PASS', 'the reference digest alone would have passed');
}));

test('f1-binary-convergence under policy required skips legacy as a diagnostic and still passes', async () => withRoot(async (root) => {
  const { formatted, result, rows } = await run(root, fakeCluster(root, { policy: 'required' }), 'f1-binary-convergence');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(rows['F1-06 legacy-64.refused-by-policy'], 'FAIL');
  assert.equal(rows['F1-06 envelope-64.bytes'], 'PASS');
}));

// ---------------------------------------------------------------------------------------
// D6 settlement label

test('o2-settlement-label: simulated on every surface of every member', async () => withRoot(async (root) => {
  const { formatted, result, rows } = await run(root, fakeCluster(root), 'o2-settlement-label');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  for (const id of ['config.settlement', 'write.202', 'write.ops', 'write.status', 'write.settlement', 'delete.202', 'delete.ops']) assert.equal(rows[`SETTLE ${id}`], 'PASS', id);
  assert.equal(rows['SETTLE write.settlement-everywhere'], 'FAIL', 'mock proofs are member-local: a diagnostic');
}));

test('o2-settlement-label-failover: survivors answer from replicated state; a missing label fails', async () => withRoot(async (root) => {
  const good = await run(root, fakeCluster(root), 'o2-settlement-label-failover');
  assert.equal(good.result.summary.status, STATUS.PASS, good.formatted);
  assert.equal(good.rows['SETTLE write-after-failover.ops'], 'PASS');
  assert.equal(good.rows['SETTLE new-leader-write.settlement'], 'PASS');
  assert.equal(good.rows['SETTLE write-after-recovery.status'], 'PASS');

  const bad = await withRoot((other) => run(other, fakeCluster(other, { replicatedLabel: null }), 'o2-settlement-label-failover'));
  assert.equal(bad.result.summary.status, STATUS.FAIL);
  assert.equal(bad.rows['SETTLE write.ops'], 'FAIL', 'followers answer from replicated state without the label');
  assert.equal(bad.rows['SETTLE write-after-failover.ops'], 'FAIL');
}));

// ---------------------------------------------------------------------------------------
// D5 registration after failover

test('s3-registration-after-failover: registered on the leader only; recovered writer accepted, idle wallet 403', async () => withRoot(async (root) => {
  const cluster = fakeCluster(root);
  const { formatted, ledger, result, rows } = await run(root, cluster, 's3-registration-after-failover');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  const registrations = ledger.filter((row) => row.kind === 'register');
  assert.equal(registrations.length, 2, 'one registration per wallet, on the leader only');
  assert.ok(registrations.every((row) => row.url === `http://127.0.0.1:${PORTS[0]}`));
  assert.equal(rows['S3-04 registration.writer.after-failover'], 'PASS', 'recovered from content');
  assert.equal(rows['S3-04 registration.idle.after-failover'], 'PASS', '403');
  assert.equal(rows['S3-04 idle.after-failover.refusal-clean'], 'PASS');
  assert.equal(rows['S3-04 no-duplicates'], 'PASS');
  assert.equal(cluster.state.up.size, 3, 'the old leader is back');
}));

test('s3-registration-after-failover records a lost registration (403) as a diagnostic, not a failure', async () => withRoot(async (root) => {
  const { formatted, result, rows } = await run(root, fakeCluster(root, { recoverRegistration: false }), 's3-registration-after-failover');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(rows['S3-04 registration.writer.after-failover'], 'FAIL');
  assert.equal(rows['S3-04 writer.after-failover.refusal-clean'], 'PASS');
}));

// ---------------------------------------------------------------------------------------
// D7 redirect and deletes under a follower KILL

test('f1-redirect-and-deletes-under-fault: 307 contract, deletes (single, subtree, namespace) and binaries converge', async () => withRoot(async (root) => {
  const cluster = fakeCluster(root);
  const { formatted, ledger, result, rows } = await run(root, cluster, 'f1-redirect-and-deletes-under-fault');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  for (const id of ['F1-03 redirect.write.member-1', 'F1-03 redirect.write.member-2', 'F1-03 redirect.write.no-operation', 'F1-03 redirect.followed-once',
    'F1-03 redirect.delete.member-1', 'S3-02 under-fault.terminal', 'F1-02 deletes.absent-everywhere', 'F1-02 deletes.siblings-kept', 'F1-06 binary-small.bytes', 'F1-06 binary-large.bytes', 'S3-02 digest.after-recovery']) {
    assert.equal(rows[id], 'PASS', id);
  }
  const burst = ledger.filter((row) => ['delete-0', 'delete-1', 'delete-subtree', 'delete-namespace', 'binary-small', 'binary-large'].includes(row.case));
  assert.equal(burst.length, 6);
  assert.ok(burst.every((row) => row.signing === 'envelope-v1'), 'deletes and binary writes under the fault are envelopes');
  assert.ok(ledger.some((row) => row.case === 'F1-03 write' && row.httpStatus === 307 && row.location), 'the redirect was recorded, not followed');
}));

test('f1-redirect-and-deletes-under-fault fails without a redirect or when a subtree delete leaves children', async () => {
  const noRedirect = await withRoot((root) => run(root, fakeCluster(root, { noRedirect: true }), 'f1-redirect-and-deletes-under-fault'));
  assert.equal(noRedirect.result.summary.status, STATUS.FAIL);
  assert.equal(noRedirect.rows['F1-03 redirect.write.member-1'], 'FAIL');

  const shallow = await withRoot((root) => run(root, fakeCluster(root, { deleteKeepsChildren: true }), 'f1-redirect-and-deletes-under-fault'));
  assert.equal(shallow.result.summary.status, STATUS.FAIL);
  assert.equal(shallow.rows['F1-02 deletes.absent-everywhere'], 'FAIL');
});

// ---------------------------------------------------------------------------------------
// D3 store upgrade

async function upgradeRoot(root, { recordJar = 'older' } = {}) {
  const jars = path.join(root, 'jars');
  await mkdir(jars, { recursive: true });
  const older = path.join(jars, 'older.jar');
  const current = path.join(jars, 'current.jar');
  await writeFile(older, 'older build');
  await writeFile(current, 'current build');
  await mkdir(path.join(root, 'pids'), { recursive: true });
  const recorded = recordJar === 'older' ? older : current;
  await writeFile(path.join(root, 'pids', 'cluster-launch.env'), `OAK_CLUSTER_SIZE=3\nOAK_BLOCKCHAIN_MODE=mock\nOAK_CONSENSUS_JAR=${recorded}\nOAK_CONSENSUS_JAR_SHA256=${sha256(await readFile(recorded))}\n`);
  return { current, older };
}

test('r6-upgrade-existing-store refuses to run without the older jar', async () => withRoot(async (root) => {
  const cluster = fakeCluster(root);
  await assert.rejects(run(root, cluster, 'r6-upgrade-existing-store'), /needs --older-jar \(or OAK_UPGRADE_FROM_JAR\)/);
}));

test('r6-upgrade-existing-store: older-jar store relaunched with the current jar binds to mock and keeps its digest', async () => withRoot(async (root) => {
  const { current, older } = await upgradeRoot(root);
  const cluster = fakeCluster(root);
  const { formatted, result, rows } = await run(root, cluster, 'r6-upgrade-existing-store', { options: { 'current-jar': current, 'older-jar': older } });
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.deepEqual(cluster.relaunches, [current]);
  for (const id of ['older-jar.running', 'binding.absent-before', 'binding.mock', 'config.mock', 'digest.unchanged-by-upgrade', 'delete.survives', 'after-upgrade-write.committed']) {
    assert.equal(rows[`R6-01u ${id}`], 'PASS', id);
  }
  assert.deepEqual(await readBinding(path.join(root, 'validator-0')).then((binding) => [binding.mode, binding.chainId]), ['mock', '0']);
}));

test('r6-upgrade-existing-store fails when the store is not bound on the first start, or the cluster does not run the older jar', async () => {
  const unbound = await withRoot(async (root) => {
    const { current, older } = await upgradeRoot(root);
    return run(root, fakeCluster(root, { bindOnRelaunch: false }), 'r6-upgrade-existing-store', { options: { 'current-jar': current, 'older-jar': older } });
  });
  assert.equal(unbound.result.summary.status, STATUS.FAIL);
  assert.equal(unbound.rows['R6-01u binding.mock'], 'FAIL');

  const wrongJar = await withRoot(async (root) => {
    const { current, older } = await upgradeRoot(root, { recordJar: 'current' });
    const cluster = fakeCluster(root);
    const outcome = await run(root, cluster, 'r6-upgrade-existing-store', { options: { 'current-jar': current, 'older-jar': older } });
    return { ...outcome, relaunches: cluster.relaunches, writes: cluster.content.size };
  });
  assert.equal(wrongJar.result.summary.status, STATUS.FAIL);
  assert.equal(wrongJar.rows['R6-01u older-jar.running'], 'FAIL');
  assert.deepEqual(wrongJar.relaunches, [], 'nothing stopped or relaunched');
  assert.equal(wrongJar.writes, 0, 'nothing written');
});

// ---------------------------------------------------------------------------------------
// D4 mixed payment mode

async function mixedRoot(root, { record = true } = {}) {
  await mkdir(path.join(root, 'pids'), { recursive: true });
  const lines = ['OAK_CLUSTER_SIZE=3', 'OAK_BLOCKCHAIN_MODE=mock'];
  if (record) lines.push('OAK_MIXED_MEMBER=2', 'OAK_MIXED_MEMBER_MODE=local', 'OAK_MIXED_MEMBER_RPC_URL=http://127.0.0.1:8545', `OAK_MIXED_MEMBER_CONTRACT_ADDRESS=0x${'5f'.repeat(20)}`);
  await writeFile(path.join(root, 'pids', 'cluster-launch.env'), `${lines.join('\n')}\n`);
}

test('q4-mixed-payment-mode: the local member stops on the first mock write; mock members commit; nothing applied on it', async () => withRoot(async (root) => {
  await mixedRoot(root);
  const cluster = fakeCluster(root, { mixed: { id: 2, mode: 'local' } });
  const { formatted, result, rows } = await run(root, cluster, 'q4-mixed-payment-mode');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  for (const id of ['launch.mixed-member', 'config.modes', 'leader.mock', 'write.committed', 'mixed.stop-reason', 'mixed.stopped', 'mixed.not-applied', 'digest.mock-members']) {
    assert.equal(rows[`Q4-MODE ${id}`], 'PASS', id);
  }
  assert.equal(rows['Q4-MODE mixed.state-before-write'], 'PASS');
  assert.ok(!cluster.state.up.has(2));
}));

test('q4-mixed-payment-mode moves leadership off the local member first', async () => withRoot(async (root) => {
  await mixedRoot(root);
  const { formatted, result, rows } = await run(root, fakeCluster(root, { leader: 2, mixed: { id: 2, mode: 'local' } }), 'q4-mixed-payment-mode');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(rows['Q4-MODE member-2.stop'], 'PASS');
  assert.equal(rows['Q4-MODE leader.mock'], 'PASS');
}));

test('q4-mixed-payment-mode fails when the local member applies the write, and needs a mixed launch', async () => {
  const applies = await withRoot(async (root) => {
    await mixedRoot(root);
    return run(root, fakeCluster(root, { mixed: { id: 2, mode: 'local', stops: false } }), 'q4-mixed-payment-mode');
  });
  assert.equal(applies.result.summary.status, STATUS.FAIL);
  assert.equal(applies.rows['Q4-MODE mixed.stop-reason'], 'FAIL');
  assert.equal(applies.rows['Q4-MODE mixed.stopped'], 'FAIL');
  assert.equal(applies.rows['Q4-MODE mixed.not-applied'], 'FAIL');

  const plain = await withRoot(async (root) => {
    await mixedRoot(root, { record: false });
    return run(root, fakeCluster(root), 'q4-mixed-payment-mode');
  });
  assert.equal(plain.result.summary.status, STATUS.FAIL);
  assert.equal(plain.rows['Q4-MODE launch.mixed-member'], 'FAIL');
});

// ---------------------------------------------------------------------------------------
// Mixed-mode launch option, exporter --store, Hardhat helper

test('start-cluster.sh refuses a mixed-mode launch without --fresh or with a non-loopback RPC, before touching anything', async () => withRoot(async (root) => {
  const jar = path.join(root, 'fake.jar');
  await writeFile(jar, 'not a jar');
  const script = path.join(repoRoot, 'modes/mock/validators/lifecycle/start-cluster.sh');
  const env = {
    CLUSTER_RUNTIME_ROOT: root, HOME: root, OAK_CONSENSUS_JAR: jar, OAK_MIXED_MEMBER: '2', OAK_MIXED_MEMBER_CONTRACT_ADDRESS: `0x${'5f'.repeat(20)}`,
    OAK_MIXED_MEMBER_MODE: 'local', OAK_MIXED_MEMBER_RPC_URL: 'http://127.0.0.1:8545', OAK_VALIDATOR_HTTP_BASE_PORT: '1', PATH: process.env.PATH,
  };
  const notFresh = spawnSync('bash', [script, '--no-caffeinate'], { encoding: 'utf8', env });
  assert.equal(notFresh.status, 1, notFresh.stdout + notFresh.stderr);
  assert.match(notFresh.stdout, /A mixed-mode launch needs --fresh/);
  const remote = spawnSync('bash', [script, '--no-caffeinate'], { encoding: 'utf8', env: { ...env, OAK_MIXED_MEMBER_MODE: 'mock', OAK_MIXED_MEMBER_RPC_URL: 'https://rpc.example/key' } });
  assert.equal(remote.status, 1);
  assert.match(remote.stdout, /must name another payment mode/);
  assert.match(remote.stdout, /loopback/);
  for (const output of [notFresh, remote]) assert.doesNotMatch(output.stdout, /Starting validator/);
  const launcher = await readFile(path.join(repoRoot, 'modes/mock/validators/debug/run-validator-node.sh'), 'utf8');
  assert.match(launcher, /OAK_MIXED_MEMBER" = "\$NODE_ID"/, 'the launcher applies the override to that member only');
  const member = await readFile(path.join(repoRoot, 'modes/mock/validators/lifecycle/member.sh'), 'utf8');
  assert.match(member, /RECORD_KEYS="[^"]*OAK_MIXED_MEMBER_CONTRACT_ADDRESS/, 'a restarted member keeps its mode');
}));

test('exportNode reads a stopped member from disk with --store', async () => {
  const calls = [];
  const execFileImpl = (file, args, options, callback) => {
    calls.push(args);
    callback(null, JSON.stringify({ canonicalSha256: 'ab', format: EXPORT_FORMAT, trees: {} }), '');
  };
  const result = await exportNode({ execFileImpl, jar: 'j.jar', store: '/tmp/r/validator-2' });
  assert.equal(result.ok, true);
  assert.deepEqual(calls[0].slice(3, 5), ['--store', '/tmp/r/validator-2']);
  assert.ok(!calls[0].includes('--url'));
});

test('hardhat chain: chain id 31337 config wrapping the repo, deploy parsed, node stopped on failure', async () => withRoot(async (root) => {
  const contractsDir = path.join(root, 'contracts');
  await mkdir(path.join(contractsDir, 'node_modules', '.bin'), { recursive: true });
  await writeFile(path.join(contractsDir, 'hardhat.config.js'), 'module.exports = { networks: { hardhat: { chainId: 1337 } } };\n');
  await writeFile(path.join(contractsDir, 'node_modules', '.bin', 'hardhat'), '#!/bin/sh\n');

  const source = hardhatConfigSource({ contractsDir, port: 8999 });
  assert.match(source, /chainId: 31337/);
  assert.match(source, new RegExp(`root: ${JSON.stringify(contractsDir).replace(/[/\\]/g, '\\$&')}`));
  assert.deepEqual(parseDeployOutput('Compiled\n{"contractAddress":"0x0000000000000000000000000000000000000abc","deployer":"0x1"}\n').contractAddress, '0x0000000000000000000000000000000000000abc');
  assert.equal(parseDeployOutput('no json'), null);

  const fake = (chainIdHex) => {
    const spawned = [];
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4242;
    child.kill = (signal) => {
      spawned.push(signal);
      setImmediate(() => child.emit('exit', null, signal));
    };
    const fetchImpl = async (_url, init) => {
      const { method } = JSON.parse(init.body);
      if (method === 'eth_chainId') return json({ id: 1, jsonrpc: '2.0', result: chainIdHex });
      return json({ id: 1, jsonrpc: '2.0', result: '0x6080' });
    };
    const execFileImpl = (file, args, options, callback) => {
      spawned.push(['deploy', ...args.slice(2)]);
      callback(null, '{"contractAddress":"0x00000000000000000000000000000000000000c0","deployer":"0xd"}\n', '');
    };
    const spawnImpl = (file, args) => {
      spawned.push([path.basename(file), ...args.slice(2)]);
      return child;
    };
    return { execFileImpl, fetchImpl, spawnImpl, spawned };
  };

  const ok = fake('0x7a69');
  const chain = await startHardhatChain({ contractsDir, execFileImpl: ok.execFileImpl, fetchImpl: ok.fetchImpl, port: 8999, spawnImpl: ok.spawnImpl, tmpRoot: root });
  assert.equal(chain.rpcUrl, 'http://127.0.0.1:8999');
  assert.equal(chain.contractAddress, '0x00000000000000000000000000000000000000c0');
  assert.deepEqual(chain.env, { OAK_MIXED_MEMBER_CONTRACT_ADDRESS: chain.contractAddress, OAK_MIXED_MEMBER_MODE: 'local', OAK_MIXED_MEMBER_RPC_URL: 'http://127.0.0.1:8999' });
  assert.deepEqual(ok.spawned[0], ['hardhat', 'node', '--hostname', '127.0.0.1', '--port', '8999']);
  assert.equal(ok.spawned[1][0], 'deploy');
  assert.ok(ok.spawned[1].includes('oakharness'));
  await chain.stop();
  assert.ok(ok.spawned.includes('SIGTERM'));

  const wrong = fake('0x539');
  await assert.rejects(startHardhatChain({ contractsDir, execFileImpl: wrong.execFileImpl, fetchImpl: wrong.fetchImpl, port: 8999, spawnImpl: wrong.spawnImpl, tmpRoot: root }), /chain id 1337, expected 31337/);
  assert.ok(wrong.spawned.includes('SIGTERM'), 'the node is stopped');
  await assert.rejects(startHardhatChain({ contractsDir: path.join(root, 'nope'), port: 8999 }), /not an installed oak-chain-smart-contracts checkout/);
}));
