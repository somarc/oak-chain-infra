// Signed admission in the harness: opt-in envelope signing and the d1-admission-envelope campaign,
// against an in-memory cluster whose leader checks envelopes the way the design's entry checkpoint
// does (w3-signed-envelope §2.4). No socket is opened: fetch and the state exporter are fakes, and
// the fake ports (18490+) are outside every local cluster's range.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { signingMode, SIGNING } from '../src/harness/client.mjs';
import { STATUS } from '../src/harness/evidence.mjs';
import { compareExports, EXPORT_FORMAT } from '../src/harness/exporter.mjs';
import { formatSummary, listCampaigns, runCampaign } from '../src/harness/index.mjs';
import { envelopeNodeName, verifyEnvelopeForm } from '../src/tx.mjs';
import { recordNodes } from '../fixtures/fake-consensus-cluster.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE_PORT = 18490;
const PORTS = [BASE_PORT, BASE_PORT + 2, BASE_PORT + 4];
const DOMAIN = Object.freeze({ name: 'Oak Chain', salt: `0x${'24'.repeat(32)}`, version: '1' });

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...headers }, status });
}

// policy: 'required' refuses legacy forms; 'both' accepts them (a mis-set cluster).
// trustClientProposalId: the pre-envelope behaviour, keeping the client's id instead of the digest.
function envelopeCluster({ policy = 'required', trustClientProposalId = false } = {}) {
  const leaderPort = PORTS[2];
  const content = new Map();
  const operations = new Map();
  const registered = new Set();
  const seen = [];
  const refuse = (status, code) => json({ code, error: code, success: false }, status);

  async function readForm(init) {
    if (init.body instanceof FormData) {
      const fields = Object.fromEntries([...init.body.entries()].filter(([name]) => name !== 'file'));
      const file = init.body.get('file');
      return { binary: file ? new Uint8Array(await file.arrayBuffer()) : undefined, fields };
    }
    return { binary: undefined, fields: Object.fromEntries(new URLSearchParams(String(init.body))) };
  }

  // Entry checkpoint: policy, deadline, digest == proposalId, signer == wallet, duplicate refusal.
  function admit(fields, binary) {
    if (!registered.has(String(fields.walletAddress).toLowerCase())) return { refusal: refuse(403, 'wallet_not_registered') };
    if (!fields.envelopeVersion) return policy === 'required' ? { refusal: refuse(400, 'envelope_required') } : { proposalId: fields.proposalId };
    if (Number(fields.deadline) < Date.now() / 1_000) return { refusal: refuse(400, 'deadline_expired') };
    const check = verifyEnvelopeForm(DOMAIN, fields, { binary });
    if (check.error) return { refusal: refuse(400, 'malformed_envelope') };
    if (!check.proposalIdMatches && !trustClientProposalId) return { refusal: refuse(400, 'proposal_id_mismatch') };
    if (!check.signerMatches) return { refusal: refuse(401, 'invalid_signature') };
    const proposalId = trustClientProposalId ? fields.proposalId : check.digest;
    if (operations.has(proposalId)) return { refusal: refuse(409, 'duplicate_proposal') };
    return { proposalId };
  }

  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const port = Number(target.port);
    seen.push(`${init.method ?? 'GET'} ${port}${target.pathname}`);
    if (!PORTS.includes(port)) throw new Error('connection refused');
    const isLeader = port === leaderPort;
    switch (target.pathname) {
      case '/health':
        return json({ clusterHealthy: true, currentRole: isLeader ? 'LEADER' : 'FOLLOWER', reachableCount: 3, totalMembers: 3 });
      case '/v1/consensus/status':
        return json({ currentLeader: `http://localhost:${leaderPort}`, currentRole: isLeader ? 'LEADER' : 'FOLLOWER' });
      case '/v1/blockchain/config':
        return json({ envelopeDomain: DOMAIN, paymentMode: 'mock' });
      case '/v1/config':
        return json({
          contractVersion: 'config.v1',
          pids: [{ attributes: [{ id: 'admission.envelope', value: policy }], pid: 'org.apache.jackrabbit.oak.segment.consensus.queue.ProposalQueueTuningConfig' }],
        });
      case '/v1/register-client': {
        const form = new URLSearchParams(String(init.body));
        registered.add(form.get('walletAddress').toLowerCase());
        return json({ clientId: form.get('clientId'), status: 'registered' });
      }
      case '/v1/propose-write':
      case '/v1/propose-delete': {
        if (!isLeader) return new Response(null, { headers: { location: `http://localhost:${leaderPort}${target.pathname}` }, status: 307 });
        const { binary, fields } = await readForm(init);
        const { proposalId, refusal } = admit(fields, binary);
        if (refusal) return refusal;
        operations.set(proposalId, { durabilityState: 'ACKED', sourceState: 'PROCESSED', state: 'COMMITTED' });
        if (target.pathname === '/v1/propose-delete') {
          content.delete(fields.contentPath);
          return json({ contentPath: fields.contentPath, operationId: proposalId, proposalId, type: 'DELETE' }, 202);
        }
        const name = fields.createdAt ? envelopeNodeName({ contentType: fields.contentType, createdAt: fields.createdAt, proposalId }) : `page-${Date.now()}-${proposalId.slice(2, 10)}`;
        const storagePath = `/oak-chain/test/${fields.organization}/content/${fields.contentType}/${name}`;
        content.set(storagePath, recordNodes(storagePath, { appliedAt: Date.now(), fields, proposalId, wallet: fields.walletAddress.toLowerCase() })[storagePath]);
        return json({ operationId: proposalId, proposalId, storagePath }, 202);
      }
      case '/api/explore': {
        const stored = content.get(target.searchParams.get('path'));
        return stored ? json({ children: [], properties: stored }) : json({ error: 'Node not found' }, 404);
      }
      default:
        if (target.pathname.startsWith('/v1/ops/operations/')) {
          if (!isLeader) return json({ error: 'Operation not found' }, 404);
          const status = operations.get(decodeURIComponent(target.pathname.split('/').pop()));
          return status ? json(status) : json({ error: 'Operation not found' }, 404);
        }
        return json({ error: 'not found' }, 404);
    }
  };

  // Strict state digest stand-in: every member holds the shared content map.
  const exporter = {
    compareExports,
    exportEverywhere: async (scope) => {
      const canonical = JSON.stringify([...content.entries()].sort(([a], [b]) => a.localeCompare(b)));
      const canonicalSha256 = createHash('sha256').update(canonical).digest('hex');
      return scope.nodes.map((node) => ({ export: { canonicalSha256, format: EXPORT_FORMAT, trees: {} }, id: node.id, ok: true, url: node.url }));
    },
  };
  return { content, exporter, fetchImpl, operations, seen };
}

async function run(cluster, campaign, { env: extraEnv = {}, options = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oak-harness-admission-'));
  const env = { CLUSTER_RUNTIME_ROOT: root, HOME: os.homedir(), OAK_VALIDATOR_HTTP_BASE_PORT: String(BASE_PORT), OPS_PROXY_PORT: '7', ...extraEnv };
  try {
    const result = await runCampaign(campaign, { 'allow-class': 'B', 'convergence-seconds': '1', 'terminal-seconds': '2', ...options }, {
      env, exporter: cluster.exporter, fetchImpl: cluster.fetchImpl, repoRoot,
    });
    const tsv = await readFile(path.join(result.dir, 'assertions.tsv'), 'utf8');
    const manifest = JSON.parse(await readFile(path.join(result.dir, 'manifest.json'), 'utf8'));
    const ledger = (await readFile(path.join(result.dir, 'ledger.ndjson'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const rows = Object.fromEntries(tsv.trim().split('\n').slice(1).map((line) => {
      const cells = line.split('\t');
      return [`${cells[0]} ${cells[1]}`, cells[5]];
    }));
    return { formatted: formatSummary(result, tsv), ledger, manifest, result, rows };
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test('signing mode: legacy by default, envelope by --envelope or OAK_TX_ENVELOPE=1', () => {
  assert.equal(signingMode({ env: {} }), SIGNING.LEGACY);
  assert.equal(signingMode({ env: { OAK_TX_ENVELOPE: '1' } }), SIGNING.ENVELOPE);
  assert.equal(signingMode({ env: { OAK_TX_ENVELOPE: '0' } }), SIGNING.LEGACY);
  assert.equal(signingMode({ env: {}, options: { envelope: true } }), SIGNING.ENVELOPE);
  assert.equal(signingMode({ env: { OAK_TX_ENVELOPE: '1' }, options: { envelope: 'false' } }), SIGNING.LEGACY, 'the flag wins over the environment');
});

test('harness writes are signed as envelopes with the cluster\'s domain when asked (OAK_TX_ENVELOPE=1)', async () => {
  const cluster = envelopeCluster();
  const { formatted, ledger, manifest, result } = await run(cluster, 'f1-one-write', { env: { OAK_TX_ENVELOPE: '1' } });
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  assert.equal(manifest.signing, SIGNING.ENVELOPE);
  const writes = ledger.filter((row) => row.kind === 'write');
  assert.equal(writes.length, 2);
  assert.ok(writes.every((row) => row.signing === 'envelope-v1' && row.httpStatus === 202 && row.operationId === row.proposalId));
  assert.ok(cluster.seen.includes(`GET ${PORTS[2]}/v1/blockchain/config`), 'the domain comes from the cluster');
  assert.ok([...cluster.content.keys()].every((storagePath) => /\/content\/page\/page-\d+-[0-9a-f]{8}$/.test(storagePath)));

  const legacy = await run(envelopeCluster(), 'f1-one-write');
  assert.equal(legacy.manifest.signing, SIGNING.LEGACY);
  assert.equal(legacy.result.summary.status, STATUS.FAIL, 'a required-policy cluster refuses the default legacy signing');
  assert.ok(legacy.ledger.filter((row) => row.kind === 'write').every((row) => row.httpStatus === 400 && row.errorCode === 'envelope_required'));
});

test('d1-admission-envelope is a class B F1-04 campaign', async () => {
  const campaign = (await listCampaigns(repoRoot)).find((entry) => entry.id === 'd1-admission-envelope');
  assert.equal(campaign.riskClass, 'B');
  assert.deepEqual(campaign.charter, ['F1-04']);
  assert.equal(campaign.scenario, 'admission-envelope');
});

test('d1-admission-envelope passes on a cluster that requires envelopes', async () => {
  const cluster = envelopeCluster();
  const { formatted, ledger, rows, result } = await run(cluster, 'd1-admission-envelope', { options: { 'settle-seconds': '0' } });
  assert.equal(result.summary.status, STATUS.PASS, formatted);
  for (const [label, scenarioId] of [['legacy', 'F1-04a'], ['replay-new-proposal-id', 'F1-04b'], ['binary-swapped', 'F1-04c'],
    ['message-tampered', 'F1-04d'], ['deadline-expired', 'F1-04e'], ['duplicate', 'F1-04f']]) {
    assert.equal(rows[`${scenarioId} ${label}.refused`], 'PASS', label);
  }
  for (const id of ['F1-04 digest.unchanged-by-refusals', 'F1-04g write.terminal', 'F1-04g write.converged', 'F1-04g delete.terminal', 'F1-04g delete.removed-from-head', 'F1-04g digest.converged']) {
    assert.equal(rows[id], 'PASS', id);
  }
  assert.equal(rows['F1-04g write.derived-path'], 'PASS');
  assert.equal(rows['F1-04 policy.required'], 'PASS');
  const swapped = ledger.find((row) => row.case === 'F1-04c');
  assert.equal(swapped.upload.size, 64, 'the binary went as a multipart file');
  assert.equal(swapped.errorCode, 'proposal_id_mismatch');
  assert.equal(ledger.filter((row) => row.kind === 'write' && row.httpStatus === 202).length, 1, 'exactly one write accepted');
  assert.equal(cluster.content.size, 0, 'the one write was deleted again');
  assert.equal(cluster.operations.size, 2, 'one write and one delete, nothing from the refusals');
});

test('d1-admission-envelope fails when legacy writes are still admitted (policy both)', async () => {
  const { result, rows } = await run(envelopeCluster({ policy: 'both' }), 'd1-admission-envelope', { options: { 'settle-seconds': '0' } });
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['F1-04a legacy.refused'], 'FAIL');
  assert.equal(rows['F1-04a legacy.never-committed'], 'FAIL');
  assert.equal(rows['F1-04 digest.unchanged-by-refusals'], 'FAIL', 'the admitted legacy write mutated state');
  assert.equal(rows['F1-04 policy.required'], 'FAIL');
});

test('d1-admission-envelope fails when a captured envelope commits under a new proposalId', async () => {
  const { result, rows } = await run(envelopeCluster({ trustClientProposalId: true }), 'd1-admission-envelope', { options: { 'settle-seconds': '0' } });
  assert.equal(result.summary.status, STATUS.FAIL);
  assert.equal(rows['F1-04b replay-new-proposal-id.refused'], 'FAIL');
  assert.equal(rows['F1-04b replay-new-proposal-id.never-committed'], 'FAIL');
  assert.equal(rows['F1-04 digest.unchanged-by-refusals'], 'FAIL');
});
