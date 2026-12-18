import assert from 'node:assert/strict';
import test from 'node:test';

import { reconcile } from '../src/harness/client.mjs';

const target = { nodes: [0, 1, 2].map((id) => ({ id, url: `http://member-${id}.test` })) };
const noSleep = { intervalMs: 0, sleep: async () => {} };
const run = { event: async () => {} };

function fakeCluster(roleOf) {
  const asked = { 0: 0, 1: 0, 2: 0 };
  const polled = [];
  const http = {
    async request(url) {
      const id = Number(/member-(\d)/.exec(url)[1]);
      if (url.endsWith('/health')) {
        asked[id] += 1;
        const role = roleOf(id, asked[id]);
        return role ? { json: { currentRole: role }, status: 200 } : { error: 'timeout', json: null, status: 0 };
      }
      polled.push(id);
      return { json: { state: polled.length < 3 ? 'PROCESSING' : 'COMMITTED' }, status: 200 };
    },
  };
  return { asked, http, polled };
}

test('reconcile asks a paused member once: later polls reuse the leader while it still answers LEADER', async () => {
  const cluster = fakeCluster((id) => (id === 2 ? null : id === 1 ? 'LEADER' : 'FOLLOWER'));

  const verdict = await reconcile(cluster.http, target, run, '0xabc', noSleep);

  assert.equal(verdict.outcome, 'COMMITTED');
  assert.deepEqual(cluster.polled, [1, 1, 1]);
  assert.deepEqual(cluster.asked, { 0: 1, 1: 3, 2: 1 }, 'the paused member 2 is asked on the first poll only');
});

test('reconcile asks every member again once the hinted leader stops answering LEADER', async () => {
  const cluster = fakeCluster((id, nth) => {
    if (id === 1) return nth === 1 ? 'LEADER' : 'FOLLOWER';
    if (id === 0) return nth === 1 ? 'FOLLOWER' : 'LEADER';
    return 'FOLLOWER';
  });

  const verdict = await reconcile(cluster.http, target, run, '0xabc', noSleep);

  assert.equal(verdict.outcome, 'COMMITTED');
  assert.equal(verdict.leader, 'http://member-0.test');
  assert.deepEqual(cluster.polled, [1, 0, 0]);
});

test('digestGate with settleMs exports again until a replaying member agrees, and judges the last export', async () => {
  const { digestGate } = await import('../src/harness/fault-scenarios.mjs');
  const exporter = await import('../src/harness/exporter.mjs');
  const asserted = [];
  const written = {};
  let rounds = 0;
  const node = (id, digest) => ({ export: { canonicalSha256: digest }, id, ok: true });
  const ctx = {
    exporter: {
      compareExports: exporter.compareExports,
      exportEverywhere: async () => {
        rounds += 1;
        return [node(0, 'aa'), node(1, rounds < 3 ? 'bb' : 'aa')];
      },
    },
    run: { assert: (row) => asserted.push(row), writeJson: async (name, value) => { written[name] = value; } },
    target: { nodes: [{ id: 0, url: 'http://member-0.test' }, { id: 1, url: 'http://member-1.test' }], size: 2 },
  };

  const comparison = await digestGate(ctx, 'R6-05', 'after-repair', { jar: 'unused.jar', pollMs: 1, required: false, settleMs: 5_000 });

  assert.equal(comparison.equal, true);
  assert.equal(rounds, 3);
  assert.equal(asserted.length, 1);
  assert.equal(asserted[0].status, 'PASS');
  assert.match(asserted[0].observed, /identical aa… \(export 3\)/);
  assert.equal(written['exports/after-repair-node-1.json'].canonicalSha256, 'aa');
});

test('reconcile starts from a given leader hint: a paused member is never asked', async () => {
  const cluster = fakeCluster((id) => (id === 2 ? null : id === 1 ? 'LEADER' : 'FOLLOWER'));

  const verdict = await reconcile(cluster.http, target, run, '0xabc', { ...noSleep, leaderHint: target.nodes[1] });

  assert.equal(verdict.outcome, 'COMMITTED');
  assert.deepEqual(cluster.asked, { 0: 0, 1: 3, 2: 0 });
});
