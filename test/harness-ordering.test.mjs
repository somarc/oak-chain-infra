// Ordering campaigns O2-01..O2-04 and the offline history checker. The checker is tested on hand-built
// histories; the campaigns run against an in-memory three-member cluster whose members each keep
// their own store and apply the ordered log after a configurable lag. No socket is opened: fetch and
// the state exporter are fakes, and the fake ports (18890+) are outside every local cluster's range.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STATUS } from '../src/harness/evidence.mjs';
import { compareExports, EXPORT_FORMAT } from '../src/harness/exporter.mjs';
import { buildModel, checkHistory, renderHistoryReport, VERDICT } from '../src/harness/history.mjs';
import { formatSummary, listCampaigns, loadSuite, runCampaign } from '../src/harness/index.mjs';
import { serializedPlan, twoClientPlan } from '../src/harness/ordering-scenarios.mjs';
import { verifyEnvelopeForm } from '../src/tx.mjs';
import { recordNodes } from '../fixtures/fake-consensus-cluster.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_PORT = 18890;
const PORTS = [BASE_PORT, BASE_PORT + 2, BASE_PORT + 4];
const DOMAIN = Object.freeze({ name: 'Oak Chain', salt: `0x${'46'.repeat(32)}`, version: '1' });
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const id = (n) => `0x${String(n).padStart(8, '0')}${'ab'.repeat(28)}`;

// ---------------------------------------------------------------------------------------
// The checker on hand-built histories

const ROOT = '/oak-chain/aa/bb/cc/0xwallet/Org/content/page';
const write = (n, extra = {}) => ({
  accepted: true, client: 'a', id: id(n), invokedAt: n * 10, kind: 'write', outcome: 'COMMITTED', path: `${ROOT}/page-${n}-${id(n).slice(2, 10)}`, returnedAt: n * 10 + 5,
  values: { 'oak:message': `m${n}`, 'oak:proposalId': id(n) }, ...extra,
});
const del = (n, target, extra = {}) => ({ accepted: true, client: 'a', id: id(n), invokedAt: n * 10, kind: 'delete', outcome: 'COMMITTED', path: target, returnedAt: n * 10 + 5, ...extra });
const props = (op, extra = {}) => ({ 'oak:message': op.values['oak:message'], 'oak:proposalId': op.id, ...extra });
const members = (nodes, count = 3) => ({ members: Array.from({ length: count }, (_, member) => ({ complete: true, errors: [], id: member, nodes: structuredClone(nodes) })), scopes: [ROOT] });
const types = (result, check) => result.checks[check].counterexamples.map((example) => example.type);

test('history checker: a serial write/delete history admitted by the model passes', () => {
  const w1 = write(1);
  const w2 = write(2);
  const d3 = del(3, w1.path);
  const d4 = del(4, w1.path); // delete of a gone target: commits, no effect
  const result = checkHistory({ observation: members({ [w2.path]: props(w2) }), ops: [w1, w2, d3, d4] });
  assert.equal(result.verdict, VERDICT.PASS, renderHistoryReport(result));
  assert.deepEqual(result.model[w1.path].allowed, ['absent']);
  assert.deepEqual(result.model[w2.path].allowed, ['present']);
});

test('history checker: real-time precedence decides which final states the model admits', () => {
  const w = write(1, { invokedAt: 10, returnedAt: 50 });
  const concurrent = del(2, w.path, { invokedAt: 20, returnedAt: 60 });
  assert.deepEqual(buildModel([w, concurrent])[w.path].allowed, ['present', 'absent'], 'overlapping: either serial order');
  const after = del(2, w.path, { invokedAt: 51, returnedAt: 60 });
  assert.deepEqual(buildModel([w, after])[w.path].allowed, ['absent'], 'the delete began after the write committed');
  const before = del(2, w.path, { invokedAt: 0, returnedAt: 5 });
  assert.deepEqual(buildModel([w, before])[w.path].allowed, ['present'], 'the delete finished before the write began');
  const refused = del(2, w.path, { accepted: false, outcome: 'REJECTED', invokedAt: 51, returnedAt: 52 });
  assert.deepEqual(buildModel([w, refused])[w.path].allowed, ['present'], 'a refused delete is not in any order');
  const unknown = del(2, w.path, { invokedAt: 51, outcome: 'UNKNOWN', returnedAt: null });
  assert.deepEqual(buildModel([w, unknown])[w.path].allowed, ['present', 'absent'], 'an unknown outcome may or may not apply');
});

test('history checker: a lost committed write fails the model with a counterexample naming it', () => {
  const w1 = write(1);
  const w2 = write(2);
  const result = checkHistory({ observation: members({ [w2.path]: props(w2) }), ops: [w1, w2] });
  assert.equal(result.verdict, VERDICT.FAIL);
  assert.deepEqual([...new Set(types(result, 'model'))], ['lost-write']);
  assert.match(renderHistoryReport(result), /lost-write.*\n.*write `0x00000001/);
});

test('history checker: a duplicate effect, a misplaced effect and wrong values fail committed-once', () => {
  const w = write(1);
  const copy = `${ROOT}/page-9-${w.id.slice(2, 10)}`;
  assert.deepEqual(types(checkHistory({ observation: members({ [copy]: props(w), [w.path]: props(w) }), ops: [w] }), 'committed-once'), ['duplicate-effect', 'duplicate-effect', 'duplicate-effect']);
  const moved = checkHistory({ observation: members({ [copy]: props(w) }), ops: [w] });
  assert.ok(types(moved, 'committed-once').includes('misplaced-effect'));
  assert.ok(types(moved, 'model').includes('lost-write'));
  const wrong = checkHistory({ observation: members({ [w.path]: props(w, { 'oak:message': 'other' }) }), ops: [w] });
  assert.deepEqual([...new Set(types(wrong, 'committed-once'))], ['value-mismatch']);
  assert.equal(wrong.verdict, VERDICT.FAIL);
});

test('history checker: an effect of a refused or REJECTED proposal fails; a refused delete that removed its target is a lost write', () => {
  const refused = write(1, { accepted: false, outcome: 'REJECTED', path: null });
  const node = `${ROOT}/page-1-${refused.id.slice(2, 10)}`;
  const result = checkHistory({ observation: members({ [node]: props(refused) }), ops: [refused] });
  assert.deepEqual([...new Set(types(result, 'rejected-no-effect'))], ['effect-of-rejected']);
  assert.equal(result.checks.unexplained.status, VERDICT.PASS, 'attributed to the refused write, not unexplained');
  const w = write(2);
  const foreign = del(3, w.path, { accepted: false, outcome: 'REJECTED' });
  const removed = checkHistory({ observation: members({}), ops: [w, foreign] });
  const lost = removed.checks.model.counterexamples[0];
  assert.equal(lost.type, 'lost-write');
  assert.match(lost.detail, /refused\/REJECTED delete/);
});

test('history checker: divergent members, unexplained nodes and path collisions fail', () => {
  const w = write(1);
  const observation = members({ [w.path]: props(w) });
  observation.members[2].nodes[w.path]['oak:message'] = 'diverged';
  const divergent = checkHistory({ observation, ops: [w] });
  assert.deepEqual(types(divergent, 'members-agree'), ['divergent-members']);
  const stray = checkHistory({ observation: members({ [w.path]: props(w), [`${ROOT}/stray`]: { 'oak:proposalId': id(77) } }), ops: [w] });
  assert.deepEqual([...new Set(types(stray, 'unexplained'))], ['unexplained-node']);
  const twin = write(2, { path: w.path });
  assert.deepEqual(types(checkHistory({ observation: members({ [w.path]: props(w) }), ops: [w, twin] }), 'collisions'), ['path-collision']);
});

test('history checker: an appliedAt order violation is a diagnostic; unknown outcomes and incomplete members are UNKNOWN', () => {
  const a = write(1, { appliedAt: 200 });
  const b = write(2, { appliedAt: 100 });
  const result = checkHistory({ observation: members({ [a.path]: props(a), [b.path]: props(b) }), ops: [a, b] });
  assert.deepEqual(types(result, 'real-time-order'), ['order-violation']);
  assert.deepEqual(types(result, 'program-order'), ['program-order-inversion']);
  assert.equal(result.checks['real-time-order'].kind, 'diagnostic');
  assert.equal(result.verdict, VERDICT.PASS, 'ordering evidence never decides the verdict');
  const pending = write(3, { outcome: 'UNKNOWN', returnedAt: null });
  assert.equal(checkHistory({ observation: members({ [a.path]: props(a) }), ops: [a, pending] }).verdict, VERDICT.UNKNOWN);
  const partial = members({ [a.path]: props(a) });
  partial.members[1].complete = false;
  assert.equal(checkHistory({ observation: partial, ops: [a] }).verdict, VERDICT.UNKNOWN);
  const dup = checkHistory({ observation: members({ [a.path]: props(a) }), ops: [a, { ...a }] });
  assert.deepEqual(types(dup, 'terminal'), ['duplicate-proposal-in-history']);
});

test('history checker: the final state must follow appliedAt where it is strict (diagnostic)', () => {
  const w = write(1, { appliedAt: 100, invokedAt: 10, returnedAt: 50 });
  const d = del(2, w.path, { appliedAt: 150, invokedAt: 20, returnedAt: 60 });
  const result = checkHistory({ observation: members({ [w.path]: props(w) }), ops: [w, d] });
  assert.equal(result.checks.model.status, VERDICT.PASS, 'overlapping: present is admitted');
  assert.deepEqual([...new Set(types(result, 'applied-order-state'))], ['applied-order-state-mismatch']);
});

test('plans: seeded and bounded', () => {
  assert.deepEqual(twoClientPlan(7, 24), twoClientPlan(7, 24), 'same seed, same plan');
  assert.notDeepEqual(twoClientPlan(7, 24), twoClientPlan(8, 24));
  const plan = twoClientPlan(7, 24);
  for (const client of ['a', 'b']) {
    assert.equal(plan[client].length, 24);
    assert.equal(plan[client].filter((step) => step.ns === 'foreign').length, 1);
    assert.deepEqual(plan[client].slice(0, 2).map((step) => `${step.kind}/${step.ns}`), ['write/own', 'write/shared']);
  }
  assert.throws(() => twoClientPlan(7, 26), /budget/);
  assert.throws(() => serializedPlan(51), /budget/);
  const serial = serializedPlan(30);
  assert.equal(serial.filter((step) => step.kind === 'delete').length, 12);
});

// ---------------------------------------------------------------------------------------
// The fake cluster: member 0 leads; each member applies the ordered log to its own store after a lag.

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, status });
}

function orderingCluster(root, {
  applyRefused = false, collide = false, diverge = null, duplicateEffect = false, followerLagMs = 0, lagMember = null, lagMs = 0, leaderLagMs = 0, loseWrite = false, policy = 'both',
} = {}) {
  const leader = 0;
  const stores = [0, 1, 2].map(() => ({ applied: new Map(), content: new Map() }));
  const queue = new Set();
  const forced = new Set();
  const registered = new Set();
  let seq = 0;
  let writes = 0;
  mkdirSync(path.join(root, 'pids'), { recursive: true });
  for (const member of [0, 1, 2]) writeFileSync(path.join(root, 'pids', `validator-${member}.pid`), String(process.pid));

  const lagOf = (member) => (member === leader ? leaderLagMs : (member === lagMember ? lagMs : followerLagMs));
  const schedule = (member, fn) => (lagOf(member) > 0 ? setTimeout(fn, lagOf(member)) : fn());
  const appliedCount = (proposalId) => stores.filter((store) => store.applied.has(proposalId)).length;
  const childrenOf = (store, prefix) => [...new Set([...store.content.keys()].filter((key) => key.startsWith(`${prefix}/`)).map((key) => key.slice(prefix.length + 1).split('/')[0]))].sort();
  const refuse = (status, code) => json({ code, error: code }, status);

  function admit(fields) {
    const wallet = String(fields.walletAddress).toLowerCase();
    if (!registered.has(wallet)) return { refusal: refuse(403, 'wallet_not_registered') };
    if (!fields.envelopeVersion) return policy === 'required' ? { refusal: refuse(400, 'envelope_required') } : { proposalId: String(fields.proposalId).toLowerCase(), wallet };
    const check = verifyEnvelopeForm(DOMAIN, fields);
    if (check.error || !check.proposalIdMatches) return { refusal: refuse(400, 'proposal_id_mismatch') };
    if (!check.signerMatches) return { refusal: refuse(401, 'signature_invalid') };
    return { proposalId: check.digest, wallet };
  }

  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const member = PORTS.indexOf(Number(target.port));
    if (member < 0) throw new Error('connection refused');
    const store = stores[member];
    const route = target.pathname;
    const role = member === leader ? 'LEADER' : 'FOLLOWER';
    if (route === '/health') return json({ clusterHealthy: true, currentRole: role });
    if (route === '/v1/consensus/status') return json({ currentLeader: `http://localhost:${PORTS[leader]}`, currentRole: role });
    if (route === '/v1/blockchain/config') return json({ envelopeDomain: DOMAIN, mode: 'mock', settlement: 'simulated' });
    if (route === '/v1/register-client') {
      registered.add(new URLSearchParams(String(init.body)).get('walletAddress').toLowerCase());
      return json({ status: 'registered' });
    }
    if (route === '/v1/propose-write' || route === '/v1/propose-delete') {
      if (member !== leader) return refuse(307, 'wrong_leader');
      const fields = Object.fromEntries(new URLSearchParams(String(init.body)));
      const { proposalId, refusal, wallet } = admit(fields);
      if (refusal) return refusal;
      if (queue.has(proposalId)) return refuse(409, 'duplicate_proposal');
      seq += 1;
      const appliedAt = 1_700_000_000_000 + seq;
      if (route === '/v1/propose-delete') {
        const victim = fields.contentPath;
        const owned = victim.includes(`/${wallet}/`);
        if (owned || applyRefused) {
          for (const index of [0, 1, 2]) {
            schedule(index, () => {
              for (const key of [...stores[index].content.keys()]) if (key === victim || key.startsWith(`${victim}/`)) stores[index].content.delete(key);
              stores[index].applied.set(proposalId, { appliedAt, kind: 'DELETE', path: victim });
            });
          }
        }
        if (!owned) return refuse(403, 'not_namespace_owner');
        queue.add(proposalId);
        return json({ contentPath: victim, operationId: proposalId, proposalId }, 202);
      }
      writes += 1;
      const prefix = proposalId.slice(2, 10);
      const name = collide ? `${fields.contentType}-collide`
        : (fields.createdAt ? `${fields.contentType}-${fields.createdAt}-${prefix}` : `${fields.contentType}-${Date.now()}${writes}-${prefix}`);
      const storagePath = `/oak-chain/${wallet.slice(2, 4)}/${wallet.slice(4, 6)}/${wallet.slice(6, 8)}/${wallet}/${fields.organization}/content/${fields.contentType}/${name}`;
      const nodeProps = recordNodes(storagePath, { appliedAt, fields, proposalId, wallet })[storagePath];
      queue.add(proposalId);
      const nth = writes;
      if (loseWrite && nth === 2) {
        forced.add(proposalId);
      } else {
        for (const index of [0, 1, 2]) {
          if (diverge === index && nth === 2) continue;
          schedule(index, () => {
            stores[index].content.set(storagePath, nodeProps);
            if (duplicateEffect && nth === 2) stores[index].content.set(`${storagePath.slice(0, storagePath.lastIndexOf('/'))}/page-dup-${prefix}`, nodeProps);
            stores[index].applied.set(proposalId, { appliedAt, kind: 'WRITE', path: storagePath });
          });
        }
      }
      return json({ operationId: proposalId, proposalId, storagePath }, 202);
    }
    if (route === '/api/explore') {
      const nodePath = target.searchParams.get('path');
      const children = childrenOf(store, nodePath);
      if (store.content.has(nodePath)) return json({ children, properties: store.content.get(nodePath) });
      return children.length ? json({ children, properties: {} }) : refuse(404, 'not_found');
    }
    const opId = decodeURIComponent(route.split('/')[route.startsWith('/v1/proposals/') ? 3 : 4] ?? '').toLowerCase();
    if (route.startsWith('/v1/ops/operations/')) {
      if (member === leader && queue.has(opId)) {
        return json({ state: forced.has(opId) || appliedCount(opId) >= 2 ? 'COMMITTED' : 'PROCESSING', sourceState: 'PROCESSED' });
      }
      return store.applied.has(opId) ? json({ answeredFrom: 'replicated-state', state: 'COMMITTED', updatedAtMs: store.applied.get(opId).appliedAt }) : refuse(404, 'not_found');
    }
    if (route.startsWith('/v1/proposals/') && route.endsWith('/status')) {
      if (member === leader && queue.has(opId)) return json({ durabilityState: 'ACKED', state: 'PROCESSED' });
      return store.applied.has(opId) ? json({ answeredFrom: 'replicated-state', appliedAt: store.applied.get(opId).appliedAt, state: 'PROCESSED' }) : refuse(404, 'not_found');
    }
    if (route === '/v1/gc/status') return json({ binary: null, segment: null });
    return refuse(404, 'not_found');
  };

  const treeOf = (map) => {
    const rootNode = { children: [], name: '', properties: [] };
    for (const [nodePath, values] of [...map.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      let node = rootNode;
      for (const name of nodePath.split('/').filter(Boolean)) {
        let child = node.children.find((entry) => entry.name === name);
        if (!child) {
          child = { children: [], name, properties: [] };
          node.children.push(child);
        }
        node = child;
      }
      node.properties = Object.entries(values).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => ({ array: false, name, type: 'STRING', values: [value] }));
    }
    return rootNode;
  };
  const exporter = {
    compareExports,
    exportEverywhere: async (scope) => scope.nodes.map((node) => {
      const map = stores[node.id].content;
      return { export: { canonicalSha256: sha256(JSON.stringify([...map.entries()].sort(([a], [b]) => a.localeCompare(b)))), format: EXPORT_FORMAT, trees: { '/': treeOf(map) }, unreadableBinaries: [] }, id: node.id, ok: true, url: node.url };
    }),
  };
  return { exporter, fetchImpl, stores };
}

async function withRoot(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oak-harness-ordering-'));
  try {
    return await fn(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

async function run(root, cluster, campaign, options = {}) {
  const env = { CLUSTER_RUNTIME_ROOT: root, HOME: os.homedir(), OAK_VALIDATOR_HTTP_BASE_PORT: String(BASE_PORT), OPS_PROXY_PORT: '7' };
  const result = await runCampaign(campaign, {
    'allow-class': 'B', 'convergence-seconds': '1', 'max-pause-ms': '5', 'poll-ms': '5', 'terminal-seconds': '3', ...options,
  }, { env, exporter: cluster.exporter, fetchImpl: cluster.fetchImpl, repoRoot });
  const tsv = await readFile(path.join(result.dir, 'assertions.tsv'), 'utf8');
  const rows = Object.fromEntries(tsv.trim().split('\n').slice(1).map((line) => {
    const cells = line.split('\t');
    return [`${cells[0]} ${cells[1]}`, cells[5]];
  }));
  const ledger = (await readFile(path.join(result.dir, 'ledger.ndjson'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const mutations = ledger.filter((row) => row.kind === 'write' || row.kind === 'delete');
  return { dir: result.dir, formatted: formatSummary(result, tsv), mutations, result, rows };
}

// ---------------------------------------------------------------------------------------
// Catalogue

test('the ordering campaigns are class B, and the ordering suite runs them without touching rebaseline', async () => {
  const byId = Object.fromEntries((await listCampaigns(repoRoot)).map((campaign) => [campaign.id, campaign]));
  for (const [campaign, scenario, charter] of [
    ['o2-serialized-history', 'serialized-history', 'O2-01'], ['o2-seeded-two-clients', 'seeded-two-clients', 'O2-02'],
    ['o2-same-wallet-collision', 'same-wallet-collision', 'O2-03'], ['o2-immediate-post-commit-reads', 'immediate-post-commit-reads', 'O2-04'],
  ]) {
    assert.equal(byId[campaign]?.riskClass, 'B', campaign);
    assert.equal(byId[campaign].scenario, scenario);
    assert.deepEqual(byId[campaign].charter, [charter]);
  }
  const { campaigns } = await loadSuite(repoRoot, 'ordering');
  assert.ok(campaigns.every((campaign) => campaign.riskClass !== 'C'), 'no faults in the ordering suite');
  assert.equal((await loadSuite(repoRoot, 'rebaseline')).suite.campaigns.length, 13, 'rebaseline unchanged');
});

// ---------------------------------------------------------------------------------------
// O2-01

test('o2-serialized-history passes with legacy signing: 30 operations, model, digest and export agree', async () => withRoot(async (root) => {
  const { formatted, mutations, result, rows } = await run(root, orderingCluster(root), 'o2-serialized-history');
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(mutations.length, 30);
  for (const check of ['terminal', 'collisions', 'committed-once', 'rejected-no-effect', 'unexplained', 'model', 'members-agree']) assert.equal(rows[`O2-01 history.${check}`], 'PASS', check);
  assert.equal(rows['O2-01 history.real-time-order'], 'PASS', 'appliedAt read from followers\' replicated state');
  assert.equal(rows['O2-01 digest.final'], 'PASS');
  assert.equal(rows['O2-01 model.strict-export'], 'PASS');
}));

test('o2-serialized-history passes with envelopes on a cluster that requires them', async () => withRoot(async (root) => {
  const { formatted, mutations, result } = await run(root, orderingCluster(root, { policy: 'required' }), 'o2-serialized-history', { envelope: true, ops: '12' });
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.ok(mutations.every((row) => row.signing === 'envelope-v1'));
}));

test('o2-serialized-history fails on a lost write, a duplicate effect, or a diverging member', async () => {
  await withRoot(async (root) => {
    const { dir, result, rows } = await run(root, orderingCluster(root, { loseWrite: true }), 'o2-serialized-history', { ops: '10' });
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['O2-01 history.model'], 'FAIL');
    assert.match(await readFile(path.join(dir, 'history', 'O2-01.md'), 'utf8'), /lost-write/);
  });
  await withRoot(async (root) => {
    const { dir, result, rows } = await run(root, orderingCluster(root, { duplicateEffect: true }), 'o2-serialized-history', { ops: '10' });
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['O2-01 history.committed-once'], 'FAIL');
    assert.match(await readFile(path.join(dir, 'history', 'O2-01.md'), 'utf8'), /duplicate-effect/);
  });
  await withRoot(async (root) => {
    const { result, rows } = await run(root, orderingCluster(root, { diverge: 2 }), 'o2-serialized-history', { ops: '10' });
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['O2-01 history.members-agree'], 'FAIL');
    assert.equal(rows['O2-01 digest.final'], 'FAIL');
  });
});

test('o2-serialized-history refuses a plan over its budget before any request', async () => withRoot(async (root) => {
  const { mutations, result, rows } = await run(root, orderingCluster(root), 'o2-serialized-history', { ops: '60' });
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['O2-01 harness.error'], 'UNKNOWN');
  assert.equal(mutations.length, 0);
}));

// ---------------------------------------------------------------------------------------
// O2-02

test('o2-seeded-two-clients passes: two interleaved clients, shared namespace, the wrong-owner delete refused', async () => withRoot(async (root) => {
  const { formatted, mutations, result, rows } = await run(root, orderingCluster(root, { followerLagMs: 2 }), 'o2-seeded-two-clients', { 'ops-per-client': '12' });
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(mutations.length, 24);
  assert.equal(rows['O2-02 foreign-delete-refused'], 'PASS');
  assert.equal(rows['O2-02 history.model'], 'PASS');
  assert.equal(new Set(mutations.map((row) => row.wallet)).size, 3, 'two own wallets and the shared one');
}));

test('o2-seeded-two-clients fails when a refused delete still removes its target', async () => withRoot(async (root) => {
  const { dir, result, rows } = await run(root, orderingCluster(root, { applyRefused: true }), 'o2-seeded-two-clients', { 'ops-per-client': '12' });
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['O2-02 history.model'], 'FAIL');
  assert.match(await readFile(path.join(dir, 'history', 'O2-02.md'), 'utf8'), /lost-write.*refused\/REJECTED delete/);
}));

// ---------------------------------------------------------------------------------------
// O2-03

test('o2-same-wallet-collision passes with legacy signing and with envelopes', async () => {
  await withRoot(async (root) => {
    const { formatted, mutations, result, rows } = await run(root, orderingCluster(root), 'o2-same-wallet-collision');
    assert.equal(result.summary.status, STATUS.PASS, formatted);
    assert.equal(mutations.length, 14);
    assert.equal(rows['O2-03 race-0.serial'], 'PASS');
    assert.equal(rows['O2-03 race-0.order'], 'PASS', 'legacy: delete sent after the write\'s 202, applied after it');
  });
  await withRoot(async (root) => {
    const { formatted, result, rows } = await run(root, orderingCluster(root, { policy: 'required' }), 'o2-same-wallet-collision', { envelope: true });
    assert.equal(result.summary.status, STATUS.PASS, formatted);
    assert.equal(rows['O2-03 burst.derived-paths'], 'PASS');
    assert.equal(rows['O2-03 race-1.serial'], 'PASS');
  });
});

test('o2-same-wallet-collision fails when closely timed writes share a path', async () => withRoot(async (root) => {
  const { result, rows } = await run(root, orderingCluster(root, { collide: true }), 'o2-same-wallet-collision');
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['O2-03 burst.distinct-paths'], 'FAIL');
  assert.equal(rows['O2-03 history.collisions'], 'FAIL');
}));

// ---------------------------------------------------------------------------------------
// O2-04

test('o2-immediate-post-commit-reads passes: leader reads its commit, followers within the bound, windows measured', async () => withRoot(async (root) => {
  const { dir, formatted, mutations, result, rows } = await run(root, orderingCluster(root, { followerLagMs: 40 }), 'o2-immediate-post-commit-reads', { 'follower-bound-seconds': '1' });
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(mutations.length, 6);
  assert.equal(rows['O2-04 leader.read-your-commit'], 'PASS');
  assert.equal(rows['O2-04 followers.within-bound'], 'PASS');
  const { windows } = JSON.parse(await readFile(path.join(dir, 'reads', 'O2-04-windows.json'), 'utf8'));
  assert.equal(windows.length, 6);
  assert.ok(windows.every((window) => window.members.filter((member) => member.role === 'leader').length === 1));
}));

test('o2-immediate-post-commit-reads fails on a stale leader read or a follower past the bound', async () => {
  await withRoot(async (root) => {
    const { result, rows } = await run(root, orderingCluster(root, { leaderLagMs: 300 }), 'o2-immediate-post-commit-reads', { 'follower-bound-seconds': '1' });
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['O2-04 leader.read-your-commit'], 'FAIL', 'COMMITTED by the two followers before the leader applied');
  });
  await withRoot(async (root) => {
    const { result, rows } = await run(root, orderingCluster(root, { lagMember: 2, lagMs: 700 }), 'o2-immediate-post-commit-reads', { 'follower-bound-seconds': '0.3' });
    assert.equal(result.summary.status, STATUS.FAIL);
    assert.equal(rows['O2-04 leader.read-your-commit'], 'PASS');
    assert.equal(rows['O2-04 followers.within-bound'], 'FAIL');
    assert.equal(rows['O2-04 history.model'], 'PASS', 'the lagging follower converges in the end');
  });
});
