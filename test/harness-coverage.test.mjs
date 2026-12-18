// Charter coverage campaigns: S3-03 follower pause (and its fail-stop variant), S3-06 warm failover loop,
// P0-04 observability contract, P0-05 idle quietness, P8 low-rate soak, P9 adversarial. Everything runs
// against fakes: the shared in-memory cluster (fixtures/fake-consensus-cluster.mjs) wrapped with the
// observability surfaces, ingress validation and the knobs each failing path needs; a fake fault
// controller, exporter, process sampler and resource sampler. No socket is opened, no process is signalled,
// no lifecycle script runs; the fake ports (18990+) are outside every local cluster's range.

import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { BASE_PORT, consensusCluster, json } from '../fixtures/fake-consensus-cluster.mjs';
import { createRun, summarize } from '../src/harness/evidence.mjs';
import { pausePlan } from '../src/harness/failover-scenarios.mjs';
import { createHttp } from '../src/harness/http.mjs';
import { formatSummary, listCampaigns, loadSuite, runCampaign } from '../src/harness/index.mjs';
import { beaconLogProblems, headProblems, historyProblems, lagProblems, observabilityContract, rateLimitProblems } from '../src/harness/observability-scenarios.mjs';
import { isGoverned, malformedCases } from '../src/harness/protocol-scenarios.mjs';
import { scanWarnErrors, signatureOf, sinceLastBoot, slopePerHour } from '../src/harness/signals.mjs';
import { isBinaryWrite, soakPlan } from '../src/harness/soak-scenarios.mjs';
import { DISPOSABLE_MARKER, resolveTarget } from '../src/harness/target.mjs';
import { recoverSigner, testKey } from '../src/tx.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GIB = 1024 ** 3;
const OPS_PORT = 7;
const PREFIX = 'org.apache.jackrabbit.oak.segment.';

const logLine = (level, logger, message) => `2026-01-02 03:04:05.678 ${level.padEnd(5)} [main] ${logger} validatorPort=1 store=/x - ${message}\n`;

// ---------------------------------------------------------------------------------------
// The fake: the shared cluster plus every surface the observability contract reads

function coverageCluster(root, knobs = {}) {
  const k = { tarBytes: [4_096, 8_192, 12_288], ...knobs };
  const base = consensusCluster(root, k.base ?? {});
  const ports = base.ports;
  const logFile = (id) => path.join(root, 'logs', `validator-${id}.log`);
  for (const id of [0, 1, 2]) {
    const store = path.join(root, `validator-${id}`);
    mkdirSync(store, { recursive: true });
    writeFileSync(path.join(store, 'data00000a.tar'), Buffer.alloc(k.tarBytes[id]));
    writeFileSync(path.join(store, 'journal.log'), 'x');
    appendFileSync(logFile(id), [
      logLine('INFO', 'o.a.j.o.s.c.s.GlobalStoreServer', 'Initializing Oak FileStore...'),
      logLine('INFO', 'o.a.j.o.s.c.e.BeaconChainClient', 'Beacon Chain Client: mode=MOCK, provider=local-clock'),
      logLine('INFO', 'o.a.j.o.s.c.a.AeronConsensusEngine', 'Initializing Ethereum epoch integration - mode=MOCK, source=local-clock, externalNetworkPolling=false, currentEpoch=0'),
      logLine('INFO', 'o.a.j.o.s.c.e.BeaconChainClient', 'Epoch refresh scheduled (interval=12s, provider=local-clock, externalNetworkPolling=false)'),
      ...(k.beaconNoise ? [logLine('ERROR', 'o.a.j.o.s.c.e.BeaconChainClient', 'Epoch update failed: HTTP 404 /epoch/finalized')] : []),
    ].join(''));
  }
  let term = 1;
  let lastLeader = 0;
  const history = [0, 1, 2].map((id) => [{ clusterTime: 1_700_000_000_000, memberId: id, newRole: id === 0 ? 'LEADER' : 'FOLLOWER', observedAtMs: 1_700_000_000_100, term: 1 }]);
  let writes = 0;
  let statusCalls = 0;
  const pausedAt = {};

  const available = () => base.members.filter((member) => member.up && !member.paused).length;
  const tarSize = (id) => readdirSync(path.join(root, `validator-${id}`)).filter((name) => /^data.*\.tar$/.test(name))
    .reduce((sum, name) => sum + statSync(path.join(root, `validator-${id}`, name)).size, 0);
  const envelope = (data) => json({ contractVersion: 'ops.v1', data, degraded: false, stalenessMs: 0 });
  const lag = (isLeader) => (isLeader ? { healthStatus: 'HEALTHY', healthy: true, measurementAvailable: true, replicationLag: 0, role: 'LEADER' }
    : (k.lagMinusOne ? { healthStatus: 'UNKNOWN', healthy: false, measurementAvailable: false, replicationLag: -1, role: 'FOLLOWER' }
      : { healthStatus: 'UNKNOWN', healthy: null, measurementAvailable: false, reason: 'leader_log_position_unknown', replicationLag: null, role: 'FOLLOWER' }));

  async function fields(body) {
    if (body instanceof FormData) return Object.fromEntries([...body.entries()].filter(([, value]) => typeof value === 'string'));
    return Object.fromEntries(new URLSearchParams(String(body ?? '')));
  }

  // The validator's ingress checks (WriteProposalHandler, DeleteProposalHandler, RegistrationHandler), each a 4xx with a code.
  async function refuse(route, init) {
    const header = init.headers?.['Content-Type'] ?? '';
    if (/json|multipart/.test(header) && typeof init.body === 'string') return json({ code: 'bad_request', error: 'unparseable form' }, 400);
    const f = await fields(init.body);
    if (route === '/v1/register-client') return /^0x[0-9a-fA-F]{40}$/.test(f.walletAddress ?? '') ? null : json({ code: 'bad_request', error: 'invalid wallet' }, 400);
    if (!/^0x[0-9a-fA-F]{40}$/.test(f.walletAddress ?? '')) return json({ code: 'bad_request', error: 'invalid wallet' }, 400);
    const write = route === '/v1/propose-write';
    if (write) {
      if (f.organization && !/^[a-zA-Z0-9_-]{1,64}$/.test(f.organization)) return json({ code: 'bad_request', error: 'organization' }, 400);
      if (!k.acceptContentTypeTraversal && f.contentType && !/^[a-zA-Z0-9_-]{1,64}$/.test(f.contentType)) return json({ code: 'bad_request', error: 'contentType' }, 400);
      if (!f.message) return json({ code: 'message_required', error: 'message' }, 400);
    } else if (!f.contentPath || f.contentPath.includes('..')) {
      return json({ code: 'bad_request', error: 'contentPath' }, 400);
    }
    if (!/^0x[0-9a-fA-F]+$/.test(f.signature ?? '')) return json({ code: 'bad_request', error: 'signature' }, 400);
    if (!/^0x[0-9a-fA-F]{8,}$/.test(f.ethereumTxHash ?? '')) return json({ code: 'bad_request', error: 'tx hash' }, 400);
    if (!/^0x[0-9a-fA-F]{64}$/.test(f.proposalId ?? '')) return json({ code: 'bad_request', error: 'proposalId' }, 400);
    let signer = null;
    try {
      signer = recoverSigner(write ? f.message : f.contentPath, f.signature);
    } catch (_error) {
      signer = null;
    }
    if (String(signer).toLowerCase() !== f.walletAddress.toLowerCase()) return json({ code: 'signature_invalid', error: 'signature' }, 401);
    return null;
  }

  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const port = Number(target.port);
    if (port === OPS_PORT && target.pathname === '/ops/v1/overview') {
      const leader = base.state().leader;
      return json({ data: { leader: leader === null ? null : { nodeId: k.opsWrongLeader ? (leader + 1) % 3 : leader, role: 'LEADER' } } });
    }
    const id = ports.indexOf(port);
    const route = target.pathname;
    const method = init.method ?? 'GET';
    const auth = init.headers?.Authorization;
    if (id >= 0 && (auth === '' || /^Bearer wrong-/.test(String(auth ?? '')))) {
      await base.fetchImpl(`http://127.0.0.1:${port}/health`); // a down or paused member does not answer at all
      return json({ code: 'unauthorized', error: 'token' }, 401);
    }
    // Availability and election come from the shared fake (it throws for a down or paused member).
    const probe = await base.fetchImpl(`http://127.0.0.1:${port}/health`);
    const role = (await probe.json()).currentRole;
    const leader = base.state().leader;
    if (leader !== null && leader !== lastLeader) {
      term += 1;
      lastLeader = leader;
      for (const member of [0, 1, 2]) history[member].unshift({ clusterTime: Date.now() - 3, memberId: member, newRole: member === leader ? 'LEADER' : 'FOLLOWER', observedAtMs: Date.now(), term });
    }
    const isLeader = role === 'LEADER';
    const leaderUrl = leader === null ? null : `http://localhost:${ports[leader]}`;
    const reachable = available();
    if (k.idleWarn && route === '/v1/consensus/status') appendFileSync(logFile(id), logLine('WARN', 'o.a.j.o.s.c.a.Something', `unexpected drift ${Date.now()}`));
    if (k.stopLeaderAfterStatus && route === '/v1/consensus/status') {
      statusCalls += 1;
      if (statusCalls === k.stopLeaderAfterStatus && leader !== null) await base.faults().member('stop', leader);
    }
    if (route === '/health') {
      return json({
        clusterHealthy: leader !== null && reachable >= 2, currentRole: role, quorumSize: 2, reachableCount: reachable, status: 'UP', totalMembers: 3,
        ...(k.placeholderHead ? { latestHead: '' } : {}), ...(leader !== null ? { committedHead: `head-${term}` } : {}),
      });
    }
    const termSource = k.termUnknown ? 'unknown' : 'aeron-log';
    if (route === '/v1/consensus/status') return json({ contractVersion: 'consensus.status.v1', currentLeader: leaderUrl, currentRole: role, currentTerm: term, reachableValidators: reachable, termSource });
    if (route === '/v1/aeron/cluster-state') {
      return json({
        clusterTime: Date.now(), currentLeader: leaderUrl, internalIngressClient: { lastConnectAt: k.reconnectLoop ? Date.now() : 1_000 + term, reconnectInProgress: false, sessionId: 100 + term, state: 'BOUND' },
        leadershipHistory: history[id], logPosition: 4_096 * term, mediaDriver: { hasCrashed: false, status: 'HEALTHY' },
        memberCount: 3, memberId: id, members: [0, 1, 2].map((member) => ({ memberId: member, role: member === leader ? 'LEADER' : 'FOLLOWER', url: `http://localhost:${ports[member]}` })),
        quorum: { current: reachable, hasQuorum: reachable >= 2, required: 2, totalMembers: 3 }, role, term, termSource,
      });
    }
    if (route === '/metrics') {
      const text = [
        `oak_consensus_is_leader ${k.metricsZero ? 0 : (isLeader ? 1 : 0)}`, `oak_validators_reachable ${k.metricsZero ? 0 : reachable}`,
        `oak_segments_disk_usage_bytes ${tarSize(id) + (k.tarMismatch ? 1 : 0)}`, `oak_segments_stored_total 1`, 'oak_mediadriver_has_crashed 0',
      ].join('\n');
      return new Response(`${text}\n`, { headers: { 'content-type': 'text/plain' }, status: 200 });
    }
    if (route === '/v1/ops/snapshots/health') return envelope({ currentRole: role, hasQuorum: reachable >= 2, leaderUrl, quorumSize: 2, reachableCount: reachable, totalMembers: 3 });
    if (route === '/v1/ops/snapshots/replication') return k.missingReplication ? json({ code: 'service_unavailable', error: 'x' }, 503) : envelope(lag(isLeader));
    if (route === '/v1/ops/snapshots/runtime') {
      return envelope({
        beacon: { epochSource: 'local-clock', externalNetworkPolling: !!k.beaconPolling, mode: 'MOCK' },
        metrics: { replication: lag(isLeader) },
        rateLimit: { burstSize: 200, enabled: true, globalRps: 1000, requestsPerSecond: k.rateMismatch ? 100 : 50, writeRps: 10 },
        validator: { selfUrl: `http://localhost:${port}` },
      });
    }
    if (route === '/v1/ops/snapshots/storage') return envelope({ storePath: path.join(root, `validator-${id}`), totalTarSizeBytes: tarSize(id) });
    if (route === '/v1/ops/snapshots/queue' && k.idleQueue && isLeader) {
      const body = await (await base.fetchImpl(url, init)).json();
      return json({ ...body, data: { ...body.data, pendingCount: k.idleQueue } });
    }
    if (route === '/v1/config') {
      if (method !== 'GET') return json({ code: 'not_found', error: 'Not found' }, 404);
      const body = await (await base.fetchImpl(url, init)).json();
      const attribute = (attrId, value, defaultValue, source, changed) => ({ changed, default: defaultValue, id: attrId, source, value });
      body.pids.push(
        { attributes: [attribute('enabled', true, true, k.rateSourceBroken ? 'system' : 'default', false), attribute('requests.per.second', 50, 100, 'file', true)], pid: `${PREFIX}http.server.RateLimiterTuningConfig` },
        { attributes: [attribute('enabled', !k.gcEnabled ? false : true, true, 'env', !k.gcEnabled)], pid: `${PREFIX}consensus.gc.RevisionGcTuningConfig` },
        { attributes: [attribute('enabled', false, true, 'env', true)], pid: `${PREFIX}consensus.binarygc.BinaryGcTuningConfig` },
        { attributes: [attribute('auth.required', true, true, 'default', false)], pid: `${PREFIX}consensus.config.TokenAuthTuningConfig` },
      );
      return json(body);
    }
    if (route === '/v1/gc/status') return json({ binary: { lastMark: null, lastRelease: null }, segment: { generation: 1, lastRun: null } });
    if (route === '/api/explore' && k.explode500 && String(target.searchParams.get('path')).includes('..')) return json({ code: 'internal_error', error: 'boom' }, 500);
    if (route === '/api/explore' && k.hideOn === id && String(target.searchParams.get('path')).includes('/P8')) return json({ code: 'not_found', error: 'Node not found' }, 404);
    if ((route === '/v1/propose-write' || route === '/v1/propose-delete' || route === '/v1/register-client') && method !== 'POST') return json({ code: 'not_found', error: 'Not found' }, 404);
    if ((route === '/v1/propose-write' || route === '/v1/propose-delete') && isLeader) {
      const refusal = await refuse(route, init);
      if (refusal) return refusal;
    }
    if (route === '/v1/register-client') {
      const refusal = await refuse(route, init);
      if (refusal) return refusal;
    }
    const response = await base.fetchImpl(url, init);
    if (route === '/v1/propose-write' && response.status === 202) {
      writes += 1;
      if (k.stopAfterWrites && writes === k.stopAfterWrites) {
        const runs = readdirSync(path.join(root, 'runs')).filter((name) => name.startsWith('p8-low-rate-soak')).sort();
        writeFileSync(path.join(root, 'runs', runs.at(-1), 'STOP'), '');
      }
    }
    // ApiErrorUtil: every 4xx answer names a code.
    if (response.status >= 400 && response.status < 500 && (response.headers.get('content-type') ?? '').includes('json')) {
      const body = await response.json();
      if (!body.code) body.code = { 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict' }[response.status] ?? 'bad_request';
      return json(body, response.status, Object.fromEntries(response.headers));
    }
    return response;
  };

  const faults = (target, options) => {
    const inner = base.faults(target, options);
    return {
      async member(action, id) {
        if (action === 'pause') pausedAt[id] = Date.now();
        if (action === 'resume' && k.failStopAfterMs !== undefined && Date.now() - (pausedAt[id] ?? Date.now()) > k.failStopAfterMs) {
          await inner.member('resume', id);
          appendFileSync(logFile(id), logLine('ERROR', 'o.a.j.o.s.c.a.AeronClusterFailureCoordinator', 'ConductorServiceTimeoutException: FATAL - service interval exceeded: timeout=10s, interval=38780491333ns'));
          await inner.member('kill', id);
          return { exitCode: 0, member: id, pidAfter: null };
        }
        return inner.member(action, id);
      },
    };
  };
  return { ...base, faults, fetchImpl };
}

// The pid file names a process serving its port and store (the fake has no real validator process).
async function fakeProcess(node) {
  let pid = null;
  try {
    pid = Number(readFileSync(node.pidFile, 'utf8').trim()) || null;
  } catch (_error) {
    pid = null;
  }
  return { command: pid ? `java -jar oak.jar --store ${node.storeDir}` : undefined, commandNamesStore: Boolean(pid), listenerPids: pid ? [pid] : [], pid, pidFile: node.pidFile, startedAt: pid ? new Date().toISOString() : null };
}

const resources = async (target) => ({
  diskFreeBytes: 500 * GIB, hostMemoryBytes: 16 * GIB, rootBytes: 1_000_000, swapUsedBytes: 0,
  members: target.nodes.map((node) => ({ alive: true, cpuPercent: 5, fdCount: 120, id: node.id, pid: process.pid, rssBytes: 300 * 1024 ** 2 })),
});

async function withRoot(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oak-harness-coverage-'));
  await writeFile(path.join(root, DISPOSABLE_MARKER), 'throwaway test root\n');
  try {
    return await fn(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

const testEnv = (root) => ({ CLUSTER_RUNTIME_ROOT: root, HOME: os.homedir(), OAK_VALIDATOR_HTTP_BASE_PORT: String(BASE_PORT), OPS_PROXY_PORT: String(OPS_PORT) });

async function run(root, cluster, campaign, options = {}) {
  const result = await runCampaign(campaign, {
    'convergence-seconds': '2', 'election-seconds': '5', 'poll-ms': '5', 'recovery-seconds': '10', 'stable-seconds': '0', 'terminal-seconds': '5', ...options,
  }, { env: testEnv(root), exporter: cluster.exporter, faults: cluster.faults, fetchImpl: cluster.fetchImpl, processInfo: fakeProcess, repoRoot, resources });
  const tsv = await readFile(path.join(result.dir, 'assertions.tsv'), 'utf8');
  const rows = Object.fromEntries(tsv.trim().split('\n').slice(1).map((line) => {
    const cells = line.split('\t');
    return [`${cells[0]} ${cells[1]}`, cells[5]];
  }));
  const kinds = Object.fromEntries(tsv.trim().split('\n').slice(1).map((line) => {
    const cells = line.split('\t');
    return [`${cells[0]} ${cells[1]}`, cells[2]];
  }));
  const ledger = (await readFile(path.join(result.dir, 'ledger.ndjson'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  return { dir: result.dir, formatted: formatSummary(result, tsv), kinds, ledger, result, rows };
}

const failing = (outcome) => Object.entries(outcome.rows).filter(([key, status]) => status !== 'PASS' && outcome.kinds[key] === 'required').map(([key]) => key);

// ---------------------------------------------------------------------------------------
// Catalogue

test('the coverage campaigns name their charter rows and classes; the observability suite is class A and rebaseline is unchanged', async () => {
  const byId = Object.fromEntries((await listCampaigns(repoRoot)).map((campaign) => [campaign.id, campaign]));
  for (const [id, riskClass, scenario, charter] of [
    ['s3-follower-pause', 'C', 'follower-pause', ['S3-03']], ['s3-follower-pause-failstop', 'C', 'follower-pause', ['S3-03']],
    ['s3-warm-failover-loop', 'C', 'warm-failover-loop', ['S3-06']], ['p0-observability-contract', 'A', 'observability-contract', ['P0-04']],
    ['p0-idle-quietness', 'A', 'idle-quietness', ['P0-05']], ['p8-low-rate-soak', 'B', 'low-rate-soak', ['P8']], ['p9-adversarial', 'B', 'adversarial', ['P9']],
  ]) {
    assert.equal(byId[id]?.riskClass, riskClass, id);
    assert.equal(byId[id].scenario, scenario);
    assert.deepEqual(byId[id].charter, charter);
  }
  assert.equal(byId['s3-follower-pause'].params.pauseSeconds, 6);
  assert.equal(byId['p0-idle-quietness'].params.idleSeconds, 1_800);
  const { campaigns } = await loadSuite(repoRoot, 'observability');
  assert.deepEqual(campaigns.map((campaign) => campaign.id), ['p0-preflight', 'p0-observability-contract', 'p0-idle-quietness']);
  assert.ok(campaigns.every((campaign) => campaign.riskClass === 'A'));
  assert.equal((await loadSuite(repoRoot, 'rebaseline')).suite.campaigns.length, 13, 'rebaseline unchanged');
});

// ---------------------------------------------------------------------------------------
// Pure pieces

test('signals: signatures group repeats, the start marker slices the log, slopes are per hour', () => {
  const a = logLine('WARN', 'o.a.Foo', 'queue 12 at 0xabc took 37ms');
  const b = logLine('WARN', 'o.a.Foo', 'queue 99 at 0xdef took 4ms');
  assert.equal(signatureOf(a), signatureOf(b));
  const scan = scanWarnErrors(`${a}${b}${logLine('ERROR', 'o.a.e.BeaconChainClient', 'Epoch fetch failed: 404')}${logLine('INFO', 'o.a.Foo', 'fine')}`, { allow: ['BeaconChainClient'] });
  assert.equal(scan.total, 3);
  assert.equal(scan.unexpected.length, 1);
  assert.equal(scan.unexpected[0].count, 2);
  assert.equal(scan.allowed.length, 1);
  const log = `${logLine('INFO', 'x', 'Initializing Oak FileStore...')}old\n${logLine('INFO', 'x', 'Initializing Oak FileStore...')}new\n`;
  assert.match(sinceLastBoot(log).text, /new/);
  assert.doesNotMatch(sinceLastBoot(log).text, /old/);
  assert.equal(Math.round(slopePerHour([{ t: 0, v: 0 }, { t: 1_800_000, v: 64 }, { t: 3_600_000, v: 128 }])), 128);
  assert.equal(slopePerHour([{ t: 0, v: 1 }]), null);
});

test('observability contract checks: lag UNKNOWN never -1, head never a placeholder, rate-limit sources, history terms, Beacon log', () => {
  assert.deepEqual(lagProblems({ healthStatus: 'UNKNOWN', healthy: null, measurementAvailable: false, replicationLag: null }, 'FOLLOWER'), []);
  assert.deepEqual(lagProblems({ healthStatus: 'HEALTHY', healthy: true, measurementAvailable: true, replicationLag: 3 }, 'FOLLOWER'), []);
  assert.ok(lagProblems({ healthStatus: 'UNKNOWN', healthy: false, measurementAvailable: false, replicationLag: -1 }, 'FOLLOWER').length >= 2);
  assert.ok(lagProblems(null, 'FOLLOWER').length === 1);
  assert.deepEqual(headProblems({ currentRole: 'LEADER' }), []);
  assert.deepEqual(headProblems({ latestHead: 'a1b2c3:0' }), []);
  assert.deepEqual(headProblems({ latestHead: '' }), ['latestHead ""']);
  assert.equal(headProblems({ committedHead: 'unknown' }).length, 1);
  const pid = (attributes) => ({ pids: [{ attributes, pid: `${PREFIX}http.server.RateLimiterTuningConfig` }] });
  assert.deepEqual(rateLimitProblems(pid([{ changed: false, default: true, id: 'enabled', source: 'default', value: true }])).problems, []);
  assert.equal(rateLimitProblems(pid([{ changed: false, default: 100, id: 'rps', source: 'default', value: 50 }])).problems.length, 1);
  assert.equal(rateLimitProblems(pid([{ changed: true, default: 100, id: 'rps', source: 'system', value: 50 }])).problems.length, 1);
  assert.equal(rateLimitProblems({ pids: [] }).problems.length, 1);
  const state = { leadershipHistory: [{ clusterTime: 5, newRole: 'LEADER', observedAtMs: 6, term: 2 }], term: 2 };
  assert.deepEqual(historyProblems(state, { isLeader: true }), []);
  assert.equal(historyProblems({ ...state, term: 3 }, { isLeader: true }).length, 1);
  assert.equal(historyProblems({ leadershipHistory: [{ clusterTime: 0, newRole: 'LEADER', observedAtMs: 0, term: 1 }], term: 1 }, { isLeader: true }).length, 2);
  const good = `${logLine('INFO', 'G', 'Initializing Oak FileStore...')}${logLine('INFO', 'B', 'Beacon Chain Client: mode=MOCK')}${logLine('INFO', 'B', 'Epoch refresh scheduled (externalNetworkPolling=false)')}`;
  const verdict = beaconLogProblems(good);
  assert.deepEqual([verdict.localClock, verdict.noTraffic, verdict.oneClient], [[], [], []]);
  const bad = beaconLogProblems(`${good}${logLine('INFO', 'B', 'Beacon Chain Client: mode=MOCK')}${logLine('WARN', 'o.a.e.BeaconChainClient', 'Background polling already started')}`);
  assert.ok(bad.oneClient.length >= 2);
  assert.ok(bad.noTraffic.length >= 1);
  assert.ok(beaconLogProblems(null).localClock.length === 1);
});

test('S3-03 pause cap: at most 90% of the 10 s Aeron service interval unless the fail-stop variant asks for more', () => {
  assert.equal(pausePlan({}).pauseMs, 6_000);
  assert.equal(pausePlan({ pauseSeconds: 9 }).pauseMs, 9_000);
  assert.throws(() => pausePlan({ pauseSeconds: 9.5 }), /exceeds Aeron's 10s service interval.*expectFailStop/);
  assert.throws(() => pausePlan({ pauseSeconds: 30 }), /fail-stops the member/);
  assert.equal(pausePlan({ expectFailStop: true, pauseSeconds: 15 }).expectFailStop, true);
  assert.throws(() => pausePlan({ expectFailStop: true, pauseSeconds: 8 }), /needs pauseSeconds above/);
});

test('P8 plan: budgets, pacing over 50 writes, the binary schedule', () => {
  const plan = soakPlan({});
  assert.equal(plan.maxWrites, 2_000);
  assert.equal(plan.binaryEvery, 100);
  assert.deepEqual([...Array(300).keys()].filter((index) => isBinaryWrite(plan, index)), [99, 199, 299]);
  assert.throws(() => soakPlan({ maxWrites: 2_001 }), /budget is 1-2000/);
  assert.throws(() => soakPlan({ maxWrites: 100, minIntervalSeconds: 1 }), /at least 5s/);
  assert.doesNotThrow(() => soakPlan({ maxIntervalSeconds: 0.1, maxWrites: 10, minIntervalSeconds: 0 }));
  assert.throws(() => soakPlan({ binaryPercent: 5 }), /binaryPercent/);
  assert.throws(() => soakPlan({ binaryBytes: 1_048_576 }), /small fixture/);
  assert.equal(soakPlan({ binaryPercent: 0 }).binaryEvery, 0);
});

test('P9 matrix: every case is a governed refusal against the fake validator, and the matrix covers the charter rows', async () => {
  const signer = testKey('p9-test-signer');
  const cases = malformedCases({ committed: null, other: testKey('p9-other'), signer, unregistered: testKey('p9-unreg') });
  const ids = cases.map((entry) => entry.id);
  for (const id of ['json-body-malformed', 'wallet-malformed', 'signature-wrong', 'tx-hash-malformed', 'proposal-id-not-hex', 'organization-traversal', 'delete-traversal', 'delete-wrong-owner', 'duplicate-proposal', 'method-get-propose-write', 'blob-traversal', 'auth-missing', 'binary-multipart-truncated']) {
    assert.ok(ids.includes(id), id);
  }
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(isGoverned({ json: { code: 'bad_request' }, status: 400 }), true);
  assert.equal(isGoverned({ json: { error: 'x' }, status: 400 }), false);
  assert.equal(isGoverned({ json: { code: 'x' }, status: 500 }), false);
});

// ---------------------------------------------------------------------------------------
// P0-04 observability contract

test('p0-observability-contract passes when every surface agrees, term source, enforced rate limits and Beacon health included', async () => withRoot(async (root) => {
  const cluster = coverageCluster(root);
  const outcome = await run(root, cluster, 'p0-observability-contract', { 'round-interval-seconds': '0.01' });
  assert.equal(outcome.result.summary.status, 'PASS', outcome.formatted);
  for (const row of ['surfaces.answered', 'leader.agreed', 'role-surfaces', 'prometheus.is-leader', 'prometheus.reachable', 'ops-proxy.leader', 'reachable-surfaces', 'members-surfaces', 'topology', 'term.hydrated', 'leadership-history', 'replication.lag-contract', 'health.latest-head', 'mediadriver.parity', 'rate-limit.source', 'segments.tar-bytes', 'segments.tar-count', 'process.identity', 'mode.mock', 'beacon.local-clock', 'beacon.no-traffic', 'beacon.one-client']) {
    assert.equal(outcome.rows[`P0-04 ${row}`], 'PASS', row);
    assert.equal(outcome.kinds[`P0-04 ${row}`], 'required', row);
  }
  for (const row of ['beacon.health-fields', 'term.source-marker', 'rate-limit.enforcement']) {
    assert.equal(outcome.rows[`P0-04 ${row}`], 'PASS', row);
    assert.equal(outcome.kinds[`P0-04 ${row}`], 'required', row);
  }
  assert.equal(outcome.ledger.length, 0, 'read-only: no mutation');
}));

test('p0-observability-contract fails on each contradiction: Prometheus zeroes, lag -1, a blank head, Beacon noise, a TAR gauge off, an unsourced rate limit, a missing snapshot', async () => {
  for (const [knob, rows] of [
    ['metricsZero', ['prometheus.is-leader', 'prometheus.reachable']],
    ['lagMinusOne', ['replication.lag-contract']],
    ['placeholderHead', ['health.latest-head']],
    ['beaconNoise', ['beacon.no-traffic']],
    ['tarMismatch', ['segments.tar-bytes']],
    ['rateSourceBroken', ['rate-limit.source']],
    ['missingReplication', ['surfaces.answered', 'replication.lag-contract']],
    ['opsWrongLeader', ['ops-proxy.leader']],
    ['termUnknown', ['term.source-marker']],
    ['rateMismatch', ['rate-limit.enforcement']],
    ['beaconPolling', ['beacon.health-fields']],
  ]) {
    await withRoot(async (root) => {
      const outcome = await run(root, coverageCluster(root, { [knob]: true }), 'p0-observability-contract', { 'round-interval-seconds': '0.01', rounds: '1' });
      assert.equal(outcome.result.summary.status, 'FAIL', knob);
      for (const row of rows) assert.equal(outcome.rows[`P0-04 ${row}`], 'FAIL', `${knob}: ${row}\n${outcome.formatted}`);
    });
  }
});

test('p0-observability-contract records a classified known contradiction as a diagnostic (params.demote)', async () => withRoot(async (root) => {
  const cluster = coverageCluster(root, { opsWrongLeader: true });
  const campaign = JSON.parse(readFileSync(path.join(repoRoot, 'modes/mock/campaigns/p0-observability-contract.json'), 'utf8'));
  assert.deepEqual(campaign.params.demote, [], 'the shipped campaign classifies nothing');
  const runsDir = path.join(root, 'runs');
  const runRecord = await createRun({ campaign, runsDir });
  const target = await resolveTarget({ env: testEnv(root), options: {}, repoRoot });
  const base = { http: createHttp({ fetchImpl: cluster.fetchImpl }), processState: fakeProcess, run: runRecord, target };
  await observabilityContract(base, { ...campaign.params, demote: ['ops-proxy.leader'], rounds: 1, roundIntervalSeconds: 0 });
  const row = runRecord.assertions.find((entry) => entry.assertionId === 'ops-proxy.leader');
  assert.equal(row.status, 'FAIL');
  assert.equal(row.kind, 'diagnostic');
  assert.match(row.note, /classified as a known contradiction/);
  assert.equal(summarize(runRecord.assertions).status, 'PASS', 'every other row holds');
}));

// ---------------------------------------------------------------------------------------
// P0-05 idle quietness

test('p0-idle-quietness passes over a quiet (shortened) window and notes the shortening', async () => withRoot(async (root) => {
  const cluster = coverageCluster(root);
  const outcome = await run(root, cluster, 'p0-idle-quietness', { 'health-seconds': '0.02', 'idle-seconds': '0.4', 'queue-seconds': '0.05', 'resources-seconds': '0.05' });
  assert.equal(outcome.result.summary.status, 'PASS', outcome.formatted);
  assert.match(outcome.formatted, /shortened window: 0\.4s of the charter's 1800s/);
  for (const row of ['window', 'pids-stable', 'leader-stable', 'queues-zero', 'log.no-unexpected-warn-error', 'log.growth', 'rss.slope', 'cpu.mean']) assert.equal(outcome.rows[`P0-05 ${row}`], 'PASS', row);
}));

test('p0-idle-quietness fails on unexpected WARN growth, a non-zero queue and an election', async () => {
  await withRoot(async (root) => {
    const outcome = await run(root, coverageCluster(root, { idleQueue: 2, idleWarn: true }), 'p0-idle-quietness', { 'health-seconds': '0.02', 'idle-seconds': '0.3', 'queue-seconds': '0.05', 'resources-seconds': '0.05' });
    assert.equal(outcome.rows['P0-05 log.no-unexpected-warn-error'], 'FAIL');
    assert.equal(outcome.rows['P0-05 queues-zero'], 'FAIL');
    assert.equal(outcome.result.summary.status, 'FAIL');
  });
  await withRoot(async (root) => {
    const cluster = coverageCluster(root, { stopLeaderAfterStatus: 9 });
    const outcome = await run(root, cluster, 'p0-idle-quietness', { 'health-seconds': '0.02', 'idle-seconds': '0.4', 'queue-seconds': '0.05', 'resources-seconds': '0.05' });
    assert.equal(outcome.rows['P0-05 leader-stable'], 'FAIL');
  });
});

// ---------------------------------------------------------------------------------------
// S3-03 follower pause

test('s3-follower-pause passes: the majority commits while one follower is paused, no false partition, catch-up, identical digest', async () => withRoot(async (root) => {
  const cluster = coverageCluster(root);
  const outcome = await run(root, cluster, 's3-follower-pause', { 'allow-class': 'C', 'pause-seconds': '0.4', 'service-interval-seconds': '0.5', 'survival-seconds': '0', writes: '2' });
  assert.equal(outcome.result.summary.status, 'PASS', outcome.formatted);
  for (const row of ['majority.commits', 'majority.no-false-partition', 'queues.bounded', 'pause.duration', 'resume.survived', 'catch-up', 'queues.baseline', 'history.committed-once', 'history.members-agree', 'digest.final']) {
    assert.equal(outcome.rows[`S3-03 ${row}`], 'PASS', row);
  }
  assert.deepEqual(cluster.faultLog.filter((entry) => /pause|resume/.test(entry)), ['pause 2', 'resume 2']);
}));

test('s3-follower-pause refuses a pause past the Aeron limit before any request, and fails (then restarts the member) when it fail-stops anyway', async () => {
  await withRoot(async (root) => {
    const cluster = coverageCluster(root);
    const outcome = await run(root, cluster, 's3-follower-pause', { 'allow-class': 'C', 'pause-seconds': '12' });
    assert.equal(outcome.rows['S3-03 harness.error'], 'UNKNOWN');
    assert.match(outcome.formatted, /exceeds Aeron's 10s service interval/);
    assert.equal(cluster.calls.length, 0, 'no request reached the cluster');
  });
  await withRoot(async (root) => {
    const cluster = coverageCluster(root, { failStopAfterMs: 50 });
    const outcome = await run(root, cluster, 's3-follower-pause', { 'allow-class': 'C', 'pause-seconds': '0.4', 'service-interval-seconds': '0.5', 'survival-seconds': '0', writes: '2' });
    assert.equal(outcome.rows['S3-03 resume.survived'], 'FAIL', outcome.formatted);
    assert.ok(cluster.faultLog.includes('start 2'), 'the fail-stopped member was restarted like a supervisor');
    assert.equal(outcome.rows['S3-03 settled.after-resume'], 'PASS');
    assert.equal(outcome.rows['S3-03 digest.final'], 'PASS');
  });
});

test('s3-follower-pause-failstop passes: the member fail-stops cleanly on SIGCONT, is restarted and catches up', async () => withRoot(async (root) => {
  const cluster = coverageCluster(root, { failStopAfterMs: 300 });
  const outcome = await run(root, cluster, 's3-follower-pause-failstop', { 'allow-class': 'C', 'fail-stop-seconds': '5', 'pause-seconds': '0.7', 'service-interval-seconds': '0.5', writes: '2' });
  assert.equal(outcome.result.summary.status, 'PASS', outcome.formatted);
  for (const row of ['pause.duration', 'failstop.exits', 'failstop.reason-logged', 'member-2.recovered', 'catch-up', 'history.committed-once', 'digest.final']) assert.equal(outcome.rows[`S3-03 ${row}`], 'PASS', row);
  assert.deepEqual(cluster.faultLog.slice(-3), ['resume 2', 'kill 2', 'start 2']);
}));

test('s3-follower-pause-failstop fails when the member survives a pause it should not', async () => withRoot(async (root) => {
  const outcome = await run(root, coverageCluster(root), 's3-follower-pause-failstop', { 'allow-class': 'C', 'fail-stop-seconds': '1', 'pause-seconds': '0.7', 'service-interval-seconds': '0.5', writes: '2' });
  assert.equal(outcome.rows['S3-03 failstop.exits'], 'FAIL');
  assert.equal(outcome.result.summary.status, 'FAIL');
}));

// ---------------------------------------------------------------------------------------
// S3-06 warm failover loop

test('s3-warm-failover-loop passes: one leader after each of 2 cycles, ingress stable, every cycle reconciled, digest identical; failover times recorded', async () => withRoot(async (root) => {
  const cluster = coverageCluster(root);
  const outcome = await run(root, cluster, 's3-warm-failover-loop', { 'allow-class': 'C', cycles: '2', 'ingress-stable-seconds': '0.05' });
  assert.equal(outcome.result.summary.status, 'PASS', outcome.formatted);
  for (const cycle of [1, 2]) {
    for (const row of ['one-leader-after-stop', 'writes.committed', 'settled.after-rejoin', 'ingress-stable', 'reconciled']) assert.equal(outcome.rows[`S3-06.c${cycle} ${row}`], 'PASS', `c${cycle} ${row}`);
  }
  assert.equal(outcome.rows['S3-06 cycles.completed'], 'PASS');
  assert.equal(outcome.rows['S3-06 failover-times'], 'PASS');
  const records = JSON.parse(await readFile(path.join(outcome.dir, 'failover/S3-06-cycles.json'), 'utf8'));
  assert.equal(records.length, 2);
  assert.ok(records.every((record) => typeof record.failoverMs === 'number' && record.newLeader !== record.oldLeader));
  assert.equal(cluster.faultLog.filter((entry) => entry.startsWith('stop')).length, 2);
}));

test('s3-warm-failover-loop fails on a reconnect loop and on a committed write lost with the leader; refuses more than 5 cycles', async () => {
  await withRoot(async (root) => {
    const outcome = await run(root, coverageCluster(root, { reconnectLoop: true }), 's3-warm-failover-loop', { 'allow-class': 'C', cycles: '1', 'ingress-stable-seconds': '0.05' });
    assert.equal(outcome.rows['S3-06.c1 ingress-stable'], 'FAIL');
  });
  await withRoot(async (root) => {
    const outcome = await run(root, coverageCluster(root, { base: { loseCommittedOnCrash: true } }), 's3-warm-failover-loop', { 'allow-class': 'C', cycles: '1', 'ingress-stable-seconds': '0.05' });
    assert.equal(outcome.rows['S3-06.c1 reconciled'], 'FAIL', outcome.formatted);
    assert.equal(outcome.result.summary.status, 'FAIL');
  });
  await withRoot(async (root) => {
    const cluster = coverageCluster(root);
    const outcome = await run(root, cluster, 's3-warm-failover-loop', { 'allow-class': 'C', cycles: '6' });
    assert.match(outcome.formatted, /cycles is 6; its budget is 0-5/);
    assert.equal(cluster.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------------------
// P8 low-rate soak

const SOAK = {
  'allow-class': 'B', 'binary-offset': '1', 'binary-percent': '1', 'digest-seconds': '0.05', 'drain-seconds': '2', 'duration-seconds': '60', 'fd-seconds': '0.02',
  'health-seconds': '0.02', 'max-interval-seconds': '0.03', 'max-writes': '4', 'min-interval-seconds': '0.01', 'queue-seconds': '0.02', 'resources-seconds': '0.02', 'slope-warmup-seconds': '0',
};

test('p8-low-rate-soak passes: every write reconciled as it commits, a binary byte-identical everywhere, periodic digests, queues drained, flat slopes', async () => withRoot(async (root) => {
  const cluster = coverageCluster(root);
  const outcome = await run(root, cluster, 'p8-low-rate-soak', SOAK);
  assert.equal(outcome.result.summary.status, 'PASS', outcome.formatted);
  for (const row of ['gc.disabled', 'soak.completed', 'ops.committed', 'ops.reconciled-continuously', 'leader.no-rotation', 'pids-stable', 'queues.baseline', 'gc.none-during', 'logs.no-fatal', 'logs.no-unexpected-warn-error', 'rss.slope', 'fd.slope', 'digests.periodic', 'history.model', 'digest.final', 'binaries.bytes', 'guard.no-abort']) {
    assert.equal(outcome.rows[`P8 ${row}`], 'PASS', row);
  }
  const summary = JSON.parse(await readFile(path.join(outcome.dir, 'soak/summary.json'), 'utf8'));
  assert.equal(summary.writesDone, 4);
  assert.equal(summary.binaries, 1);
  assert.ok(summary.digests.length >= 1);
  assert.equal(outcome.ledger.filter((row) => row.kind === 'write').length, 4);
}));

test('p8-low-rate-soak stops on the STOP file with a summary, and --resume finishes it in the same namespace', async () => withRoot(async (root) => {
  const cluster = coverageCluster(root, { stopAfterWrites: 2 });
  const first = await run(root, cluster, 'p8-low-rate-soak', { ...SOAK, 'binary-percent': '0' });
  assert.equal(first.rows['P8 soak.completed'], 'UNKNOWN', first.formatted);
  assert.match(first.formatted, /operator \(STOP file\)/);
  const state = JSON.parse(await readFile(path.join(first.dir, 'soak/state.json'), 'utf8'));
  assert.equal(state.writesDone, 2);
  assert.equal(state.completed, false);
  const second = await run(root, cluster, 'p8-low-rate-soak', { ...SOAK, 'binary-percent': '0', resume: first.dir });
  assert.equal(second.result.summary.status, 'PASS', second.formatted);
  const history = JSON.parse(await readFile(path.join(second.dir, 'history/P8.json'), 'utf8'));
  assert.equal(history.ops.length, 4, 'the resumed history holds the earlier writes');
  assert.equal(new Set(history.ops.map((op) => op.values.organization)).size, 1, 'one namespace');
  await assert.rejects(readFile(path.join(second.dir, 'STOP')));
}));

test('p8-low-rate-soak fails when a member does not hold the writes, refuses to write with GC enabled, and refuses the budget', async () => {
  await withRoot(async (root) => {
    const outcome = await run(root, coverageCluster(root, { hideOn: 2 }), 'p8-low-rate-soak', { ...SOAK, 'binary-percent': '0', 'max-writes': '2' });
    assert.equal(outcome.rows['P8 ops.reconciled-continuously'], 'FAIL');
    assert.equal(outcome.result.summary.status, 'FAIL');
  });
  await withRoot(async (root) => {
    const outcome = await run(root, coverageCluster(root, { gcEnabled: true }), 'p8-low-rate-soak', SOAK);
    assert.equal(outcome.rows['P8 gc.disabled'], 'FAIL');
    assert.equal(outcome.ledger.filter((row) => row.kind === 'write').length, 0, 'no write with GC enabled');
  });
  await withRoot(async (root) => {
    const cluster = coverageCluster(root);
    const outcome = await run(root, cluster, 'p8-low-rate-soak', { ...SOAK, 'max-writes': '100' });
    assert.match(outcome.formatted, /a soak of more than 50 writes waits at least 5s/);
    assert.equal(cluster.calls.length, 0);
  });
});

// ---------------------------------------------------------------------------------------
// P9 adversarial

test('p9-adversarial passes: every malformed request is a governed 4xx, followers redirect, nothing created, digest unchanged', async () => withRoot(async (root) => {
  const cluster = coverageCluster(root);
  const outcome = await run(root, cluster, 'p9-adversarial', { 'allow-class': 'B', 'spacing-ms': '0' });
  assert.equal(outcome.result.summary.status, 'PASS', outcome.formatted);
  const cases = Object.keys(outcome.rows).filter((key) => key.startsWith('P9 case.'));
  assert.ok(cases.length >= 28, `${cases.length} cases`);
  assert.ok(cases.every((key) => outcome.rows[key] === 'PASS'));
  for (const row of ['sentinel.committed', 'wrong-leader.redirect', 'no-5xx', 'no-operation', 'processes.survived', 'digest.unchanged']) assert.equal(outcome.rows[`P9 ${row}`], 'PASS', row);
  for (const row of ['no-leader.contract', 'no-quorum.contract']) {
    assert.equal(outcome.rows[`P9 ${row}`], 'UNKNOWN');
    assert.equal(outcome.kinds[`P9 ${row}`], 'diagnostic');
  }
  assert.equal(outcome.ledger.filter((row) => row.kind === 'write').length, 2, 'the sentinel and its duplicate resend');
}));

test('p9-adversarial fails on a 5xx and on an accepted traversal that mutates state', async () => {
  await withRoot(async (root) => {
    const outcome = await run(root, coverageCluster(root, { explode500: true }), 'p9-adversarial', { 'allow-class': 'B', 'spacing-ms': '0' });
    assert.equal(outcome.rows['P9 case.explore-traversal'], 'FAIL');
    assert.equal(outcome.rows['P9 no-5xx'], 'FAIL');
  });
  await withRoot(async (root) => {
    const outcome = await run(root, coverageCluster(root, { acceptContentTypeTraversal: true }), 'p9-adversarial', { 'allow-class': 'B', 'spacing-ms': '0' });
    assert.equal(outcome.rows['P9 case.legacy-content-type-traversal'], 'FAIL');
    assert.equal(outcome.rows['P9 no-operation'], 'FAIL');
    assert.equal(outcome.rows['P9 digest.unchanged'], 'FAIL', outcome.formatted);
  });
});

test('p8 and p9 refuse the long-lived legacy root before any request', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'oak-home-'));
  const root = path.join(home, 'oak-chain');
  mkdirSync(root, { recursive: true });
  try {
    for (const campaign of ['p8-low-rate-soak', 'p9-adversarial']) {
      const cluster = coverageCluster(root);
      const result = await runCampaign(campaign, { 'allow-class': 'B', 'allow-live-root': true, ...(campaign.startsWith('p8') ? SOAK : {}) }, {
        env: { ...testEnv(root), HOME: home }, exporter: cluster.exporter, fetchImpl: cluster.fetchImpl, processInfo: fakeProcess, repoRoot, resources,
      });
      assert.equal(result.summary.status, 'FAIL');
      assert.match(await readFile(path.join(result.dir, 'assertions.tsv'), 'utf8'), /refuses the long-lived legacy root/);
      assert.equal(cluster.calls.length, 0, campaign);
    }
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});
