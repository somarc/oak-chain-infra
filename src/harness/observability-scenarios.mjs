// Observability scenarios (risk class A, read-only), charter §7 phase 0: P0-04 the observability contract
// and P0-05 idle quietness. Track K of the orientation: no single API or metric family is authoritative
// without parity checks, and a missing or blank sample is a failure, never a zero.
//
// Every contract row below names the validator surface it reads (oak-segment-consensus, src/main):
//   /health                      HealthHandler.handleHealth: reachableCount, totalMembers, quorumSize, currentRole,
//                                committedHead/latestHead only when set (putHeadState)
//   /v1/consensus/status         ConsensusStatusHandler: currentRole, currentLeader, currentTerm, reachableValidators
//   /v1/aeron/cluster-state      AeronApiHandler.getClusterStateData: role, memberId, term, clusterTime, members,
//                                memberCount, quorum{required,current,totalMembers,hasQuorum}, mediaDriver,
//                                internalIngressClient, leadershipHistory[{observedAtMs, clusterTime, term, newRole}]
//   /v1/ops/snapshots/*          ops.v1 envelope {contractVersion, data, degraded, stalenessMs} (OpsSnapshotCache);
//                                replication data from AeronClusterStateView.buildReplicationLagStatus
//   /metrics                     ConsensusMetrics: oak_consensus_is_leader, oak_validators_reachable,
//                                oak_segments_disk_usage_bytes and oak_segments_stored_total (top-level data*.tar of
//                                the store, MetricsHandler.updateDynamicMetrics), oak_mediadriver_has_crashed
//   /v1/config                   OsgiConfigApiHandler: per attribute value, default, source, changed
//   validator log                BeaconChainClient / AeronConsensusEngine.initializeEthereumIntegration lines
// Charter fields the validator does not serve are reported as UNKNOWN diagnostics (validator gaps), never
// asserted: Beacon health (epochSource, externalNetworkPolling: BeaconChainClient.getHealthStatus has no
// route), a term-source marker (leadershipTermKnown is not exposed) and the rate limiter's enforced state
// (RateLimiter.RateLimitMetrics has no route).
//
// A campaign may classify a known contradiction: `params.demote` lists assertion ids recorded as
// diagnostics, each with a note saying so, so the classification is part of the evidence.

import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { DRAIN_GAUGES, queueSnapshots } from './destructive-scenarios.mjs';
import { STATUS } from './evidence.mjs';
import { sampleHostResources } from './guard.mjs';
import { leadersIn, parseMetric, sampleCluster } from './observe.mjs';
import { assertSurfaceParity } from './scenarios.mjs';
import { BEACON_SIGNATURES, countMatches, isPlaceholder, scanWarnErrors, sinceLastBoot, slopePerHour } from './signals.mjs';
import { processState as defaultProcessState } from './target.mjs';

const pass = (ok) => (ok ? STATUS.PASS : STATUS.FAIL);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const MIB = 1024 ** 2;

function brief(value, max = 300) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const portOf = (url) => {
  try {
    return Number(new URL(String(url)).port) || null;
  } catch (_error) {
    return null;
  }
};

export const logPath = (target, id) => path.join(target.logDir, `validator-${id}.log`);

// The last `maxBytes` of a member's log (null when unreadable).
export async function readLogTail(target, id, maxBytes = 16 * MIB) {
  try {
    const text = await readFile(logPath(target, id), 'utf8');
    return text.length > maxBytes ? text.slice(-maxBytes) : text;
  } catch (_error) {
    return null;
  }
}

export async function logBytes(target, id) {
  try {
    return (await stat(logPath(target, id))).size;
  } catch (_error) {
    return null;
  }
}

// The log written since `offset` (a rotated, shorter log is read from its start).
export async function logTextSince(target, id, offset) {
  try {
    const buffer = await readFile(logPath(target, id));
    return buffer.subarray(buffer.length < offset ? 0 : offset).toString('utf8');
  } catch (_error) {
    return null;
  }
}

// Top-level data*.tar of a store directory (what oak_segments_* count): logical bytes and file count.
export async function tarInventory(storeDir) {
  try {
    const names = (await readdir(storeDir)).filter((name) => name.startsWith('data') && name.endsWith('.tar'));
    const sizes = await Promise.all(names.map(async (name) => {
      const info = await stat(path.join(storeDir, name));
      return info.isFile() ? info.size : null;
    }));
    const files = sizes.filter((size) => size !== null);
    return { bytes: files.reduce((sum, size) => sum + size, 0), count: files.length };
  } catch (error) {
    return { bytes: null, count: null, error: error.message };
  }
}

// ---------------------------------------------------------------------------------------
// Pure contract checks (one member's payloads → a list of problems; empty means the contract holds)

// Follower lag is a measured non-negative value, or explicitly UNKNOWN: replicationLag null,
// measurementAvailable false, healthStatus UNKNOWN, healthy null (never -1 labelled unhealthy).
export function lagProblems(data, role) {
  if (!data || typeof data !== 'object') return ['replication data missing'];
  const problems = [];
  const lag = data.replicationLag;
  if (typeof lag === 'number' && lag < 0) problems.push(`replicationLag ${lag} (negative)`);
  if (data.measurementAvailable === true) {
    if (!(typeof lag === 'number' && lag >= 0)) problems.push(`measured but replicationLag ${JSON.stringify(lag)}`);
    if (!['HEALTHY', 'LAGGING'].includes(data.healthStatus)) problems.push(`measured but healthStatus ${data.healthStatus}`);
  } else if (data.measurementAvailable === false) {
    if (lag !== null) problems.push(`unmeasured but replicationLag ${JSON.stringify(lag)} (expected null)`);
    if (data.healthStatus !== 'UNKNOWN') problems.push(`unmeasured but healthStatus ${data.healthStatus} (expected UNKNOWN)`);
    if (data.healthy !== null) problems.push(`unmeasured but healthy ${JSON.stringify(data.healthy)} (expected null)`);
    if (String(role).toUpperCase() === 'LEADER') problems.push('the leader reports its own lag as unmeasured');
  } else {
    problems.push(`measurementAvailable ${JSON.stringify(data.measurementAvailable)} (missing)`);
  }
  return problems;
}

// committedHead/latestHead are absent when unknown, never an empty or placeholder string.
export function headProblems(health) {
  if (!health || typeof health !== 'object') return ['/health missing'];
  return ['committedHead', 'latestHead'].filter((key) => Object.hasOwn(health, key) && (typeof health[key] !== 'string' || isPlaceholder(health[key])))
    .map((key) => `${key} ${JSON.stringify(health[key])}`);
}

const SOURCES = new Set(['default', 'file', 'env', 'secret']);

// Every rate-limiter attribute names its source; a default-sourced value equals its default and is not
// marked changed; a changed value is not default-sourced.
// Runtime snapshot rateLimit key -> RateLimiterTuningConfig attribute id on /v1/config.
const RATE_LIMIT_KEYS = [['enabled', 'enabled'], ['requestsPerSecond', 'requests.per.second'], ['burstSize', 'burst.size'], ['globalRps', 'global.rps'], ['writeRps', 'write.rps']];

export function rateLimitProblems(configJson) {
  const pid = (configJson?.pids ?? []).find((entry) => String(entry.pid).endsWith('RateLimiterTuningConfig'));
  if (!pid) return { problems: ['RateLimiterTuningConfig missing from /v1/config'], values: null };
  const problems = [];
  const values = {};
  for (const attribute of pid.attributes ?? []) {
    values[attribute.id] = attribute.value ?? null;
    if (!SOURCES.has(attribute.source)) problems.push(`${attribute.id}: source ${JSON.stringify(attribute.source)}`);
    if (typeof attribute.changed !== 'boolean') problems.push(`${attribute.id}: changed ${JSON.stringify(attribute.changed)}`);
    if (attribute.source === 'default' && (attribute.changed === true || JSON.stringify(attribute.value) !== JSON.stringify(attribute.default))) {
      problems.push(`${attribute.id}: source default but value ${JSON.stringify(attribute.value)} vs default ${JSON.stringify(attribute.default)}${attribute.changed ? ', changed' : ''}`);
    }
  }
  if ((pid.attributes ?? []).length === 0) problems.push('RateLimiterTuningConfig has no attributes');
  return { problems, values };
}

// Leadership history separates wall-clock observation (observedAtMs) and Aeron cluster time, both set,
// and records the post-transition term: the leader's newest entry is its LEADER transition at the current term.
export function historyProblems(state, { isLeader }) {
  const history = state?.leadershipHistory;
  if (!Array.isArray(history)) return ['leadershipHistory missing'];
  const problems = [];
  history.forEach((entry, index) => {
    if (!(Number(entry?.observedAtMs) > 0)) problems.push(`#${index} observedAtMs ${JSON.stringify(entry?.observedAtMs)}`);
    if (!(Number(entry?.clusterTime) > 0)) problems.push(`#${index} clusterTime ${JSON.stringify(entry?.clusterTime)}`);
    if (!Number.isInteger(entry?.term) || entry.term < 0) problems.push(`#${index} term ${JSON.stringify(entry?.term)}`);
    if (!entry?.newRole) problems.push(`#${index} newRole missing`);
  });
  if (isLeader) {
    const newest = history[0];
    if (!newest) problems.push('the leader has no leadership history');
    else if (String(newest.newRole).toUpperCase() !== 'LEADER') problems.push(`the leader's newest entry is ${newest.newRole}`);
    else if (newest.term !== state.term) problems.push(`the leader's newest LEADER entry has term ${newest.term}, current term ${state.term}`);
  }
  return problems;
}

// Beacon in mock mode, from the running process's log (since its last start): local-clock epochs, no
// external polling, no Beacon WARN/ERROR or provider request, one client and one poller per process.
export function beaconLogProblems(text) {
  if (text === null || text === undefined) return { booted: false, localClock: ['log unreadable'], noTraffic: ['log unreadable'], oneClient: ['log unreadable'] };
  const { booted, text: slice } = sinceLastBoot(text);
  const noBoot = booted ? [] : ['no start marker ("Initializing Oak FileStore") in the readable log'];
  const localClock = [...noBoot];
  if (countMatches(slice, /externalNetworkPolling=false/) === 0) localClock.push('no "externalNetworkPolling=false" line since the start');
  if (countMatches(slice, /externalNetworkPolling=true/) > 0) localClock.push('"externalNetworkPolling=true" logged');
  const beacon = scanWarnErrors(slice, { allow: BEACON_SIGNATURES }).allowed;
  const noTraffic = [...noBoot, ...beacon.map((entry) => `${entry.count}× ${entry.signature}`)];
  const provider = slice.split('\n').filter((line) => /beaconcha\.in|\/epoch\/(?:finalized|latest)/i.test(line) && !/\b(?:WARN|ERROR)\b/.test(line)).length;
  if (provider > 0) noTraffic.push(`${provider} other line(s) naming the Beacon provider or its /epoch endpoints`);
  const clients = countMatches(slice, /Beacon Chain Client: mode=/);
  const pollers = countMatches(slice, /Epoch refresh scheduled/);
  const oneClient = [...noBoot];
  if (clients !== 1) oneClient.push(`${clients} "Beacon Chain Client: mode=" lines since the start (expected 1)`);
  if (pollers > 1) oneClient.push(`${pollers} "Epoch refresh scheduled" lines`);
  if (countMatches(slice, /Background polling already started/) > 0) oneClient.push('"Background polling already started"');
  return { booted, localClock, noTraffic, oneClient };
}

// ---------------------------------------------------------------------------------------
// Sampling

const SNAPSHOTS = ['health', 'replication', 'runtime', 'storage'];

async function sampleSnapshots(http, node) {
  const entries = await Promise.all(SNAPSHOTS.map(async (name) => {
    const response = await http.request(`${node.url}/v1/ops/snapshots/${name}`);
    return [name, { degraded: response.json?.degraded ?? null, json: response.json, status: response.status }];
  }));
  return Object.fromEntries(entries);
}

// Prometheus TAR gauges against the filesystem, read back to back; retried so a flush between the two
// reads is not mistaken for a disagreement.
async function tarParity(http, node, attempts = 3) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const metrics = await http.request(`${node.url}/metrics`, { headers: { Accept: 'text/plain' } });
    const fs = await tarInventory(node.storeDir);
    last = {
      fsBytes: fs.bytes, fsCount: fs.count, fsError: fs.error ?? null, metricBytes: parseMetric(metrics.text, 'oak_segments_disk_usage_bytes'),
      metricCount: parseMetric(metrics.text, 'oak_segments_stored_total'), status: metrics.status,
    };
    if (last.metricBytes !== null && last.metricBytes === last.fsBytes && last.metricCount === last.fsCount) return last;
    await sleep(200);
  }
  return last;
}

function contractAssert(run, params) {
  const demote = new Set(params.demote ?? []);
  return (row) => run.assert(demote.has(row.assertionId) && (row.kind ?? 'required') === 'required'
    ? { ...row, kind: 'diagnostic', note: `${row.note ? `${row.note}; ` : ''}classified as a known contradiction by the campaign (params.demote)` }
    : row);
}

function perNode(results) {
  return results.map(({ id, problems }) => (problems.length ? `${id}: ${problems.join('; ')}` : `${id}: ok`)).join(' | ');
}

// ---------------------------------------------------------------------------------------
// P0-04 observability contract

export async function observabilityContract(base, params) {
  const { http, run, target } = base;
  const sid = 'P0-04';
  const assert = contractAssert(run, params);
  const getProcess = base.processState ?? defaultProcessState;
  const size = target.size;
  const roundsWanted = Math.max(1, Number(params.rounds ?? 3));
  const intervalMs = Number(params.roundIntervalSeconds ?? 1) * 1_000;
  await run.event('scenario.start', { rounds: roundsWanted, scenarioId: sid });

  const rounds = [];
  for (let round = 0; round < roundsWanted; round += 1) {
    const sample = await sampleCluster(http, target, { raw: true });
    const snapshots = await Promise.all(target.nodes.map((node) => sampleSnapshots(http, node)));
    sample.nodes.forEach((node, index) => { node.snapshots = snapshots[index]; });
    rounds.push(sample);
    await run.appendSample({ kind: 'observability', round, ...sample });
    if (round + 1 < roundsWanted) await sleep(intervalMs);
  }
  const once = await Promise.all(target.nodes.map(async (node) => {
    const [config, blockchain, tar, proc, log] = await Promise.all([
      http.request(`${node.url}/v1/config`), http.request(`${node.url}/v1/blockchain/config`), tarParity(http, node), getProcess(node), readLogTail(target, node.id),
    ]);
    return { blockchain, config, id: node.id, log, proc, tar };
  }));
  await run.writeJson('observability/P0-04-once.json', once.map(({ log, ...rest }) => ({ ...rest, config: rest.config.json, logChars: log === null ? null : log.length })));

  // Every surface answered, in every round.
  const missing = [];
  rounds.forEach((sample, round) => sample.nodes.forEach((node) => {
    for (const [name, status] of [['/health', node.health.status], ['/v1/consensus/status', node.consensus.status], ['/v1/aeron/cluster-state', node.aeron.status], ['/metrics', node.metrics.status]]) {
      if (status !== 200) missing.push(`r${round} ${node.id}${name} http ${status}`);
    }
    for (const name of SNAPSHOTS) {
      const snap = node.snapshots[name];
      if (snap.status !== 200 || !snap.json?.data) missing.push(`r${round} ${node.id}/v1/ops/snapshots/${name} http ${snap.status}${snap.status === 200 ? ' (no data)' : ''}`);
    }
  }));
  for (const entry of once) {
    if (entry.config.status !== 200 || entry.config.json?.contractVersion !== 'config.v1') missing.push(`${entry.id}/v1/config http ${entry.config.status}`);
    if (entry.blockchain.status !== 200) missing.push(`${entry.id}/v1/blockchain/config http ${entry.blockchain.status}`);
    if (entry.log === null) missing.push(`${entry.id} validator log unreadable (${logPath(target, entry.id)})`);
  }
  assert({
    assertionId: 'surfaces.answered', evidence: 'samples.ndjson', expected: `every surface answers on all ${size} members in every round: /health, consensus, Aeron, /metrics, ops snapshots (${SNAPSHOTS.join(', ')}), /v1/config, /v1/blockchain/config and the validator log (a missing sample fails)`,
    observed: missing.length ? brief(missing) : `${rounds.length} rounds complete`, scenarioId: sid, status: pass(missing.length === 0),
  });

  // One agreed leader, the basis of every parity row.
  const leaderUrls = rounds.map((sample) => leadersIn(sample).map((node) => node.url));
  const oneLeader = leaderUrls.every((urls) => urls.length === 1) && new Set(leaderUrls.flat()).size === 1;
  const leaderUrl = oneLeader ? leaderUrls[0][0] : null;
  const named = rounds.flatMap((sample) => sample.nodes.map((node) => [node.consensus.currentLeader, node.aeron.currentLeader]));
  assert({
    assertionId: 'leader.agreed', evidence: 'samples.ndjson', expected: 'exactly one LEADER in every round, the same member, named by every member on /v1/consensus/status and /v1/aeron/cluster-state',
    observed: `${leaderUrls.map((urls) => urls.join('+') || 'none').join(' | ')}; named ${brief([...new Set(named.flat().map(String))])}`, scenarioId: sid,
    status: pass(oneLeader && named.every(([consensus, aeron]) => consensus === leaderUrl && aeron === leaderUrl)),
  });
  const last = rounds.at(-1);
  const leaderNode = last.nodes.find((node) => node.url === leaderUrl) ?? null;

  // Role, Prometheus and OPS parity (shared with p0-preflight; OPS is required here).
  await assertSurfaceParity({ http, run, target }, last, leaderUrl, { assert, opsKind: params.opsParity === 'diagnostic' ? 'diagnostic' : 'required' });

  // Reachable and membership counts agree across /health, consensus, Aeron and the ops health snapshot.
  const counts = last.nodes.map((node) => {
    const a = node.raw?.aeron ?? {};
    const opsHealth = node.snapshots.health.json?.data ?? {};
    return {
      id: node.id,
      members: [node.health.totalMembers, a.memberCount ?? null, a.quorum?.totalMembers ?? null, opsHealth.totalMembers ?? null],
      quorum: [node.raw?.health?.quorumSize ?? null, a.quorum?.required ?? null, opsHealth.quorumSize ?? null],
      reachable: [node.health.reachableCount, node.raw?.consensus?.reachableValidators ?? null, a.quorum?.current ?? null, opsHealth.reachableCount ?? null],
    };
  });
  const need = Math.floor(size / 2) + 1;
  assert({
    assertionId: 'reachable-surfaces', evidence: 'samples.ndjson', expected: 'reachable count identical on /health, /v1/consensus/status (reachableValidators), Aeron quorum.current and the ops health snapshot',
    observed: counts.map((entry) => `${entry.id}:${entry.reachable.map(String).join('/')}`).join(' '), scenarioId: sid,
    status: pass(counts.every((entry) => entry.reachable.every((value) => typeof value === 'number' && value === entry.reachable[0]))),
  });
  assert({
    assertionId: 'members-surfaces', evidence: 'samples.ndjson', expected: `${size} members and quorum ${need} on /health, Aeron (memberCount, quorum) and the ops health snapshot`,
    observed: counts.map((entry) => `${entry.id}: members ${entry.members.map(String).join('/')} quorum ${entry.quorum.map(String).join('/')}`).join(' | '), scenarioId: sid,
    status: pass(counts.every((entry) => entry.members.every((value) => value === size) && entry.quorum.every((value) => value === need))),
  });

  // Topology introspection: node ids 0..n-1, this member's URL, n-1 peers, from Aeron and the runtime snapshot.
  const ids = [...Array(size).keys()];
  const topology = last.nodes.map((node, index) => {
    const a = node.raw?.aeron ?? {};
    const problems = [];
    if (a.memberId !== index) problems.push(`memberId ${JSON.stringify(a.memberId)} (expected ${index})`);
    const members = Array.isArray(a.members) ? a.members : null;
    if (!members) problems.push('members missing');
    else {
      const memberIds = members.map((member) => member.memberId).sort((x, y) => x - y);
      if (JSON.stringify(memberIds) !== JSON.stringify(ids)) problems.push(`member ids ${JSON.stringify(memberIds)}`);
      const self = members.find((member) => member.memberId === a.memberId);
      if (!self || portOf(self.url) !== target.nodes[index].port) problems.push(`self url ${self?.url ?? 'missing'}`);
      if (members.length - 1 !== size - 1) problems.push(`${members.length - 1} peers`);
    }
    const selfUrl = node.snapshots.runtime.json?.data?.validator?.selfUrl;
    if (isPlaceholder(selfUrl) || portOf(selfUrl) !== target.nodes[index].port) problems.push(`runtime selfUrl ${JSON.stringify(selfUrl ?? null)}`);
    return { id: node.id, problems };
  });
  assert({
    assertionId: 'topology', evidence: 'samples.ndjson', expected: `each member reports node id ${ids.join('/')} in order, its own URL (Aeron members and runtime selfUrl), and ${size - 1} peers; together exactly ids ${ids.join(',')}`,
    note: 'charter names self_url_configured/peer_urls_count (OSGi introspection); the validator serves the same facts as Aeron members and runtime selfUrl',
    observed: perNode(topology), scenarioId: sid, status: pass(topology.every((entry) => entry.problems.length === 0)),
  });

  // Term: Aeron's leadershipTermId applied in log order (AeronConsensusEngine.onNewLeadershipTermEvent), so
  // identical on every member and on both surfaces, and steady across rounds.
  const terms = rounds.map((sample) => sample.nodes.map((node) => [node.raw?.aeron?.term ?? null, node.raw?.consensus?.currentTerm ?? null]));
  const flatTerms = terms.flat(2);
  assert({
    assertionId: 'term.hydrated', evidence: 'samples.ndjson', expected: 'every member reports the same integer term on /v1/aeron/cluster-state (term) and /v1/consensus/status (currentTerm), in every round',
    observed: terms.map((round) => round.map(([a, c]) => `${a}/${c}`).join(' ')).join(' | '), scenarioId: sid,
    status: pass(flatTerms.every((value) => Number.isInteger(value) && value >= 0) && new Set(flatTerms).size === 1),
  });
  // termSource: aeron-log once a term event (or a snapshot holding the term) is applied, unknown before (jackrabbit-oak #46).
  const termSources = last.nodes.map((node) => ({ aeron: node.raw?.aeron?.termSource, consensus: node.raw?.consensus?.termSource, id: node.id }));
  assert({
    assertionId: 'term.source-marker', evidence: 'samples.ndjson',
    expected: 'with a leader agreed, every member marks its term native: termSource aeron-log on /v1/consensus/status and /v1/aeron/cluster-state',
    observed: termSources.map((entry) => `${entry.id}: ${entry.consensus ?? 'absent'}/${entry.aeron ?? 'absent'}`).join(' '), scenarioId: sid,
    status: termSources.some((entry) => entry.consensus === undefined && entry.aeron === undefined) ? STATUS.UNKNOWN
      : pass(termSources.every((entry) => entry.consensus === 'aeron-log' && entry.aeron === 'aeron-log')),
  });

  // Leadership history: observation time and cluster time both set; the leader's newest entry carries the current term.
  const history = last.nodes.map((node) => ({ id: node.id, problems: historyProblems(node.raw?.aeron, { isLeader: node.url === leaderUrl }) }));
  assert({
    assertionId: 'leadership-history', evidence: 'samples.ndjson', expected: 'every leadershipHistory entry has observedAtMs > 0, clusterTime > 0, an integer term and newRole; the leader\'s newest entry is LEADER at the current term',
    observed: perNode(history), scenarioId: sid, status: leaderNode ? pass(history.every((entry) => entry.problems.length === 0)) : STATUS.UNKNOWN,
  });

  // Replication lag: a measured non-negative value or an explicit UNKNOWN, on the replication snapshot and the
  // runtime snapshot's metrics, which must agree on whether it was measured.
  const lag = last.nodes.map((node) => {
    const data = node.snapshots.replication.json?.data ?? null;
    const runtime = node.snapshots.runtime.json?.data?.metrics?.replication ?? null;
    const problems = lagProblems(data, node.health.role);
    if (runtime) {
      problems.push(...lagProblems(runtime, node.health.role).map((problem) => `runtime: ${problem}`));
      if (data && runtime.measurementAvailable !== data.measurementAvailable) problems.push('runtime and replication snapshots disagree on measurementAvailable');
    }
    return { id: node.id, observed: data ? `${data.measurementAvailable ? `lag ${data.replicationLag}` : 'UNKNOWN'}` : 'missing', problems };
  });
  assert({
    assertionId: 'replication.lag-contract', evidence: 'samples.ndjson', expected: 'follower lag is a measured non-negative value, or replicationLag null with healthStatus UNKNOWN and healthy null; never -1; the leader measures 0',
    observed: lag.map((entry) => `${entry.id}: ${entry.observed}${entry.problems.length ? ` (${entry.problems.join('; ')})` : ''}`).join(' | '), scenarioId: sid,
    status: pass(lag.every((entry) => entry.problems.length === 0)),
  });

  // Head fields on /health: absent when there is no head, never a blank or placeholder string.
  const heads = last.nodes.map((node) => ({ id: node.id, problems: headProblems(node.raw?.health) }));
  assert({
    assertionId: 'health.latest-head', evidence: 'samples.ndjson', expected: '/health committedHead and latestHead are absent or a real head (never empty, "null", "unknown" or a zero placeholder)',
    observed: last.nodes.map((node, index) => `${node.id}: latestHead ${Object.hasOwn(node.raw?.health ?? {}, 'latestHead') ? 'set' : 'absent'}${heads[index].problems.length ? ` (${heads[index].problems.join('; ')})` : ''}`).join(' | '),
    scenarioId: sid, status: pass(heads.every((entry) => entry.problems.length === 0)),
  });

  // MediaDriver crash state: Prometheus against Aeron cluster-state.
  const media = last.nodes.map((node) => ({ id: node.id, metric: parseMetric(node.raw?.metricsText, 'oak_mediadriver_has_crashed'), state: node.raw?.aeron?.mediaDriver?.hasCrashed }));
  assert({
    assertionId: 'mediadriver.parity', evidence: 'samples.ndjson', expected: 'oak_mediadriver_has_crashed equals Aeron cluster-state mediaDriver.hasCrashed on every member',
    observed: media.map((entry) => `${entry.id}:${entry.metric}/${entry.state}`).join(' '), scenarioId: sid,
    status: pass(media.every((entry) => entry.metric !== null && typeof entry.state === 'boolean' && entry.metric === (entry.state ? 1 : 0))),
  });

  // Rate limit provenance (/v1/config): sources distinguish defaults from configured values.
  const limits = once.map((entry) => ({ id: entry.id, ...rateLimitProblems(entry.config.json) }));
  assert({
    assertionId: 'rate-limit.source', evidence: 'observability/P0-04-once.json', expected: 'every RateLimiterTuningConfig attribute has source default|file|env|secret; default-sourced values equal their default and are not changed; changed values are not default-sourced',
    observed: perNode(limits), scenarioId: sid, status: pass(limits.every((entry) => entry.problems.length === 0)),
  });
  const distinct = new Set(limits.map((entry) => JSON.stringify(entry.values)));
  assert({
    assertionId: 'rate-limit.cluster-consistent', evidence: 'observability/P0-04-once.json', expected: 'the same effective rate limits on every member', kind: 'diagnostic',
    observed: distinct.size === 1 ? 'identical' : brief(limits.map((entry) => `${entry.id}: ${JSON.stringify(entry.values)}`)), scenarioId: sid, status: pass(distinct.size === 1),
  });
  // The running limiter's settings (runtime snapshot rateLimit, jackrabbit-oak #46) against /v1/config.
  const enforcement = last.nodes.map((node) => {
    const enforced = node.snapshots.runtime.json?.data?.rateLimit ?? null;
    const configured = limits.find((entry) => entry.id === node.id)?.values ?? null;
    if (!enforced || !configured) return { id: node.id, missing: !enforced ? 'rateLimit not served' : 'no RateLimiterTuningConfig' };
    const diffs = RATE_LIMIT_KEYS.filter(([, id]) => id in configured)
      .filter(([key, id]) => JSON.stringify(enforced[key]) !== JSON.stringify(configured[id]))
      .map(([key, id]) => `${key} ${JSON.stringify(enforced[key])} vs ${id} ${JSON.stringify(configured[id])}`);
    return { diffs, id: node.id };
  });
  assert({
    assertionId: 'rate-limit.enforcement', evidence: 'samples.ndjson', expected: 'the limits the running rate limiter enforces (runtime snapshot rateLimit) equal /v1/config on every member',
    observed: enforcement.map((entry) => `${entry.id}: ${entry.missing ?? (entry.diffs.length ? entry.diffs.join('; ') : 'equal')}`).join(' | '), scenarioId: sid,
    status: enforcement.some((entry) => entry.missing) ? STATUS.UNKNOWN : pass(enforcement.every((entry) => entry.diffs.length === 0)),
  });

  // Segment byte gauge: top-level data*.tar logical bytes of the store, not Aeron files or allocation.
  assert({
    assertionId: 'segments.tar-bytes', evidence: 'observability/P0-04-once.json', expected: 'oak_segments_disk_usage_bytes equals the summed size of <store>/data*.tar on every member',
    observed: once.map((entry) => `${entry.id}: metric ${entry.tar.metricBytes} fs ${entry.tar.fsBytes}${entry.tar.fsError ? ` (${entry.tar.fsError})` : ''}`).join(' | '), scenarioId: sid,
    status: pass(once.every((entry) => entry.tar.metricBytes !== null && entry.tar.fsBytes !== null && entry.tar.metricBytes === entry.tar.fsBytes)),
  });
  assert({
    assertionId: 'segments.tar-count', evidence: 'observability/P0-04-once.json', expected: 'oak_segments_stored_total equals the number of <store>/data*.tar on every member',
    observed: once.map((entry) => `${entry.id}: metric ${entry.tar.metricCount} fs ${entry.tar.fsCount}`).join(' | '), scenarioId: sid,
    status: pass(once.every((entry) => entry.tar.metricCount !== null && entry.tar.fsCount !== null && entry.tar.metricCount === entry.tar.fsCount)),
  });
  const storage = await Promise.all(last.nodes.map(async (node, index) => {
    const data = node.snapshots.storage.json?.data ?? {};
    const real = async (p) => realpath(p).catch(() => path.resolve(String(p)));
    const samePath = data.storePath ? (await real(data.storePath)) === (await real(target.nodes[index].storeDir)) : false;
    return { id: node.id, samePath, storePath: data.storePath ?? null, totalTarSizeBytes: data.totalTarSizeBytes ?? null };
  }));
  assert({
    assertionId: 'segments.storage-snapshot', evidence: 'samples.ndjson', expected: 'the storage snapshot names this member\'s store and its totalTarSizeBytes equals the gauge', kind: 'diagnostic',
    note: 'the storage snapshot counts every *.tar under the store (HealthHandler.addTarEntries), the gauge only top-level data*.tar',
    observed: storage.map((entry, index) => `${entry.id}: storePath ${entry.samePath ? 'ok' : entry.storePath}; tar ${entry.totalTarSizeBytes} vs gauge ${once[index].tar.metricBytes}`).join(' | '), scenarioId: sid,
    status: pass(storage.every((entry, index) => entry.samePath && entry.totalTarSizeBytes === once[index].tar.metricBytes)),
  });

  // Process and filesystem identity: the pid file names a live process on this store, serving the port.
  assert({
    assertionId: 'process.identity', evidence: 'observability/P0-04-once.json', expected: 'each pid file names a live process whose command line names its store and which serves its port',
    observed: once.map((entry) => `${entry.id}: pid ${entry.proc.pid ?? 'none'}${entry.proc.commandNamesStore ? '' : ' (store not named)'} listeners ${entry.proc.listenerPids?.join(',') || 'none'}`).join(' | '), scenarioId: sid,
    status: pass(once.every((entry) => entry.proc.pid && entry.proc.commandNamesStore && entry.proc.listenerPids?.includes(entry.proc.pid))),
  });

  // Beacon in mock mode.
  const modes = once.map((entry) => entry.blockchain.json?.mode ?? null);
  assert({
    assertionId: 'mode.mock', evidence: 'observability/P0-04-once.json', expected: '/v1/blockchain/config mode is mock on every member (the Beacon rows are the mock contract)',
    observed: modes.map(String).join(','), scenarioId: sid, status: pass(modes.every((mode) => mode === 'mock')),
  });
  // The live Beacon client's health (runtime snapshot beacon, jackrabbit-oak #46).
  const beacons = last.nodes.map((node) => ({ beacon: node.snapshots.runtime.json?.data?.beacon ?? null, id: node.id }));
  assert({
    assertionId: 'beacon.health-fields', evidence: 'samples.ndjson', expected: 'every member\'s Beacon health reports epochSource=local-clock and externalNetworkPolling=false',
    observed: beacons.map((entry) => `${entry.id}: ${entry.beacon ? `${entry.beacon.epochSource}/${entry.beacon.externalNetworkPolling}` : 'not served'}`).join(' '), scenarioId: sid,
    status: beacons.some((entry) => !entry.beacon) ? STATUS.UNKNOWN
      : pass(beacons.every((entry) => entry.beacon.epochSource === 'local-clock' && entry.beacon.externalNetworkPolling === false)),
  });
  const beacon = once.map((entry) => ({ id: entry.id, ...beaconLogProblems(entry.log) }));
  for (const [assertionId, key, expected] of [
    ['beacon.local-clock', 'localClock', 'since its last start each member logged externalNetworkPolling=false (local-clock epochs) and never externalNetworkPolling=true'],
    ['beacon.no-traffic', 'noTraffic', 'since its last start no member logged a Beacon WARN/ERROR or a Beacon provider request (beaconcha.in, /epoch/finalized, /epoch/latest)'],
    ['beacon.one-client', 'oneClient', 'one Beacon client per process: one "Beacon Chain Client: mode=" line, at most one poller, never "Background polling already started"'],
  ]) {
    assert({
      assertionId, evidence: 'logs', expected, observed: beacon.map((entry) => `${entry.id}: ${entry[key].length ? entry[key].join('; ') : 'ok'}`).join(' | '),
      scenarioId: sid, status: pass(beacon.every((entry) => entry[key].length === 0)),
    });
  }

  const degraded = last.nodes.flatMap((node) => SNAPSHOTS.filter((name) => node.snapshots[name].degraded !== false).map((name) => `${node.id}/${name}:${node.snapshots[name].degraded}`));
  assert({
    assertionId: 'ops-snapshots.fresh', evidence: 'samples.ndjson', expected: 'no ops snapshot reports degraded', kind: 'diagnostic',
    observed: degraded.length ? degraded.join(' ') : 'none degraded', scenarioId: sid, status: pass(degraded.length === 0),
  });
}

// ---------------------------------------------------------------------------------------
// P0-05 idle quietness: a fault-free, write-free window. No election, no process exit, queues stay
// zero, no unexpected WARN/ERROR (known mock Beacon noise counted apart), bounded CPU, RSS and log slopes.

export async function idleQuietness(base, params) {
  const { http, run, target } = base;
  const sid = 'P0-05';
  const getProcess = base.processState ?? defaultProcessState;
  const sampleResources = base.resources ?? sampleHostResources;
  const idleMs = Number(params.idleSeconds ?? 1_800) * 1_000;
  const charterMs = 1_800_000;
  const healthMs = Number(params.healthSeconds ?? 5) * 1_000;
  const queueMs = Number(params.queueSeconds ?? 10) * 1_000;
  const resourceMs = Number(params.resourcesSeconds ?? 30) * 1_000;
  const allow = params.allowWarn ?? BEACON_SIGNATURES;
  const gauges = params.queueGauges ?? DRAIN_GAUGES;
  const note = idleMs < charterMs ? `shortened window: ${idleMs / 1_000}s of the charter's ${charterMs / 1_000}s` : '';
  const ctx = { http, run, target };

  const status = async () => Promise.all(target.nodes.map(async (node) => {
    const response = await http.request(`${node.url}/v1/consensus/status`, { timeout: 2_000 });
    return { id: node.id, role: String(response.json?.currentRole ?? '').toUpperCase() || null, status: response.status, term: response.json?.currentTerm ?? null };
  }));
  const aeronPositions = async () => Promise.all(target.nodes.map(async (node) => (await http.request(`${node.url}/v1/aeron/cluster-state`)).json?.logPosition ?? null));

  const basePids = (await Promise.all(target.nodes.map(getProcess))).map((proc) => proc.pid ?? null);
  const logStart = await Promise.all(target.nodes.map((node) => logBytes(target, node.id)));
  const positionsStart = await aeronPositions();
  const queueStart = await queueSnapshots(ctx);
  await run.event('scenario.start', { idleMs, pids: basePids, scenarioId: sid });

  const leaders = [];
  const terms = new Set();
  let leaderless = 0;
  const queueViolations = [];
  let queueMissing = 0;
  let queueSamples = 0;
  const pidChanges = [];
  const resources = [];
  const logSeries = target.nodes.map(() => []);
  const started = Date.now();
  let nextQueue = started;
  let nextResource = started;
  while (Date.now() - started < idleMs) {
    const now = Date.now();
    const views = await status();
    const lead = views.filter((view) => view.role === 'LEADER').map((view) => view.id);
    if (lead.length === 0) leaderless += 1;
    leaders.push(lead.join('+') || 'none');
    for (const view of views) if (view.term !== null) terms.add(view.term);
    await run.appendSample({ at: new Date(now).toISOString(), kind: 'idle.status', views });
    if (now >= nextQueue) {
      nextQueue = now + queueMs;
      const snaps = await queueSnapshots(ctx);
      queueSamples += 1;
      for (const snap of snaps) {
        if (!snap.data) {
          queueMissing += 1;
          continue;
        }
        for (const gauge of gauges) if (typeof snap.data[gauge] === 'number' && snap.data[gauge] !== 0) queueViolations.push(`${snap.id}:${gauge}=${snap.data[gauge]}`);
      }
      await run.appendSample({ at: new Date(now).toISOString(), kind: 'idle.queue', snaps });
    }
    if (now >= nextResource) {
      nextResource = now + resourceMs;
      const sample = await sampleResources(target, { includeRootSize: false }).catch(() => null);
      if (sample) resources.push({ at: now, sample });
      const pids = (await Promise.all(target.nodes.map(getProcess))).map((proc) => proc.pid ?? null);
      pids.forEach((pid, index) => { if (pid !== basePids[index]) pidChanges.push(`${index}: ${basePids[index]} → ${pid ?? 'none'}`); });
      const sizes = await Promise.all(target.nodes.map((node) => logBytes(target, node.id)));
      sizes.forEach((size, index) => { if (size !== null) logSeries[index].push({ t: now, v: size }); });
      await run.appendSample({ at: new Date(now).toISOString(), kind: 'idle.resources', logBytes: sizes, pids, sample });
    }
    await sleep(Math.max(0, Math.min(healthMs, started + idleMs - Date.now())));
  }
  const elapsedMs = Date.now() - started;
  const positionsEnd = await aeronPositions();
  const queueEnd = await queueSnapshots(ctx);

  run.assert({
    assertionId: 'window', expected: `an uninterrupted idle window of ${idleMs / 1_000}s`, note,
    observed: `${Math.round(elapsedMs / 1_000)}s, ${leaders.length} status samples, ${queueSamples} queue samples, ${resources.length} resource samples`, scenarioId: sid,
    status: pass(elapsedMs >= idleMs && leaders.length > 0),
  });
  run.assert({
    assertionId: 'pids-stable', evidence: 'samples.ndjson', expected: 'no validator process exits or is replaced', note,
    observed: basePids.includes(null) ? `no pid at start: ${basePids.join(',')}` : (pidChanges.length ? [...new Set(pidChanges)].join('; ') : `stable ${basePids.join(',')}`), scenarioId: sid,
    status: basePids.includes(null) ? STATUS.FAIL : pass(pidChanges.length === 0),
  });
  const distinctLeaders = new Set(leaders);
  run.assert({
    assertionId: 'leader-stable', evidence: 'samples.ndjson', expected: 'one LEADER in every sample, the same member, at one term (no election)', note,
    observed: `${[...distinctLeaders].join(' → ')}; terms ${[...terms].join(',') || 'none reported'}; ${leaderless} leaderless sample(s)`, scenarioId: sid,
    status: pass(distinctLeaders.size === 1 && !distinctLeaders.has('none') && !leaders.some((value) => value.includes('+')) && terms.size === 1),
  });
  run.assert({
    assertionId: 'queues-zero', evidence: 'samples.ndjson', expected: `every queue gauge (${gauges.join(', ')}) is 0 on every member in every sample`, note,
    observed: queueMissing ? `${queueMissing} queue snapshot(s) missing` : (queueViolations.length ? brief([...new Set(queueViolations)]) : `${queueSamples} samples, all zero`), scenarioId: sid,
    status: queueSamples === 0 || queueMissing ? STATUS.FAIL : pass(queueViolations.length === 0),
  });

  const scans = await Promise.all(target.nodes.map(async (node, index) => {
    const text = logStart[index] === null ? null : await logTextSince(target, node.id, logStart[index]);
    return { id: node.id, scan: text === null ? null : scanWarnErrors(text, { allow }) };
  }));
  await run.writeJson('logs/P0-05-signatures.json', scans);
  const unexpected = scans.flatMap((entry) => (entry.scan?.unexpected ?? []).map((sig) => `${entry.id}: ${sig.count}× ${sig.signature}`));
  run.assert({
    assertionId: 'log.no-unexpected-warn-error', evidence: 'logs/P0-05-signatures.json', expected: 'no WARN/ERROR in any validator log during the window, other than the allow-listed known noise', note,
    observed: scans.some((entry) => !entry.scan) ? `log unreadable on ${scans.filter((entry) => !entry.scan).map((entry) => entry.id).join(',')}` : (unexpected.length ? brief(unexpected) : 'none'),
    scenarioId: sid, status: scans.some((entry) => !entry.scan) ? STATUS.FAIL : pass(unexpected.length === 0),
  });
  const known = scans.flatMap((entry) => (entry.scan?.allowed ?? []).map((sig) => `${entry.id}: ${sig.count}× ${sig.signature}`));
  run.assert({
    assertionId: 'log.known-noise', evidence: 'logs/P0-05-signatures.json', expected: 'no allow-listed noise either (the mock Beacon signatures should be gone)', kind: 'diagnostic',
    observed: known.length ? brief(known) : 'none', scenarioId: sid, status: pass(known.length === 0),
  });

  const hours = elapsedMs / 3_600_000;
  const logMax = Number(params.logBytesPerHourMax ?? 4 * MIB);
  const growth = target.nodes.map((node, index) => {
    const series = logSeries[index];
    let bytes = 0;
    for (let k = 1; k < series.length; k += 1) bytes += Math.max(0, series[k].v - series[k - 1].v);
    return { id: node.id, perHour: series.length >= 2 && hours > 0 ? bytes / hours : null };
  });
  run.assert({
    assertionId: 'log.growth', evidence: 'samples.ndjson', expected: `each validator log grows by at most ${(logMax / MIB).toFixed(1)} MiB/hour while idle`, note,
    observed: growth.map((entry) => `${entry.id}: ${entry.perHour === null ? '?' : `${(entry.perHour / MIB).toFixed(3)} MiB/h`}`).join(' '), scenarioId: sid,
    status: growth.some((entry) => entry.perHour === null) ? STATUS.UNKNOWN : pass(growth.every((entry) => entry.perHour <= logMax)),
  });

  const rssMax = Number(params.rssSlopeMaxMiBPerHour ?? 128);
  const rss = target.nodes.map((node) => slopePerHour(resources.map(({ at, sample }) => ({ t: at, v: sample.members?.find((member) => member.id === node.id)?.rssBytes ?? NaN }))));
  run.assert({
    assertionId: 'rss.slope', evidence: 'samples.ndjson', expected: `each validator's RSS slope at most ${rssMax} MiB/hour (least squares over the window)`, note,
    observed: rss.map((slope, index) => `${index}: ${slope === null ? '?' : `${(slope / MIB).toFixed(1)} MiB/h`}`).join(' '), scenarioId: sid,
    status: rss.some((slope) => slope === null) ? STATUS.UNKNOWN : pass(rss.every((slope) => slope / MIB <= rssMax)),
  });
  const cpuMax = Number(params.cpuIdleMaxPercent ?? 100);
  const cpu = resources.map(({ sample }) => (sample.members ?? []).reduce((sum, member) => sum + (member.cpuPercent ?? NaN), 0)).filter(Number.isFinite);
  const meanCpu = cpu.length ? cpu.reduce((sum, value) => sum + value, 0) / cpu.length : null;
  run.assert({
    assertionId: 'cpu.mean', evidence: 'samples.ndjson', expected: `combined validator CPU averages at most ${cpuMax}% while idle`, note,
    observed: meanCpu === null ? 'no CPU sample' : `mean ${meanCpu.toFixed(1)}%, max ${Math.max(...cpu).toFixed(1)}% over ${cpu.length} samples`, scenarioId: sid,
    status: meanCpu === null ? STATUS.UNKNOWN : pass(meanCpu <= cpuMax),
  });

  run.assert({
    assertionId: 'aeron.log-position', evidence: 'samples.ndjson', expected: 'the Aeron log does not advance while no client writes', kind: 'diagnostic',
    observed: positionsStart.map((position, index) => `${index}: ${position} → ${positionsEnd[index]}`).join(' '), scenarioId: sid,
    status: positionsStart.concat(positionsEnd).some((value) => value === null) ? STATUS.UNKNOWN : pass(positionsStart.every((position, index) => position === positionsEnd[index])),
  });
  const finalized = queueStart.map((snap, index) => {
    const before = snap.data?.totalFinalizedCountLifetime;
    const after = queueEnd[index].data?.totalFinalizedCountLifetime;
    return typeof before === 'number' && typeof after === 'number' ? after - before : null;
  });
  run.assert({
    assertionId: 'proposals.finalized', evidence: 'samples.ndjson', expected: 'no proposal finalized during the window (totalFinalizedCountLifetime unchanged)', kind: 'diagnostic',
    observed: finalized.map((delta, index) => `${index}: +${delta ?? '?'}`).join(' '), scenarioId: sid,
    status: finalized.some((delta) => delta === null) ? STATUS.UNKNOWN : pass(finalized.every((delta) => delta === 0)),
  });
}

export const SCENARIOS = Object.freeze({
  'idle-quietness': idleQuietness,
  'observability-contract': observabilityContract,
});
