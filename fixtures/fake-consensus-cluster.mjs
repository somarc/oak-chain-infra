// In-memory three-member consensus cluster shared by the harness tests (destructive, failover, soak,
// adversarial and observability campaigns): a committed log, each member applying it to its own store,
// leader-local operation status, durability votes, pause/kill/start, Aeron snapshots and queue limits,
// plus a fake fault controller, fake store operations and a fake exporter. No socket is opened, no
// process is signalled and no lifecycle script runs: `fetchImpl` answers every request in memory, and the
// fake ports (18990+ by default) are outside every local cluster's range.

import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { compareExports, EXPORT_FORMAT } from '../src/harness/exporter.mjs';
import { collectionOf, FILE_CONTENT } from '../src/record.mjs';

export const BASE_PORT = 18990;
export const PORTS = [BASE_PORT, BASE_PORT + 2, BASE_PORT + 4];
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// A write as a genesis 2.4.0 validator stores it (jackrabbit-oak RecordContract), keyed by node path: the record, and
// any bytes in its file child's jcr:content. The other test fakes reuse it.
export function recordNodes(storagePath, { appliedAt, blobId = null, fields, file = null, mimeType = null, proposalId, wallet }) {
  const at = new Date(appliedAt).toISOString();
  const nodes = {
    [storagePath]: {
      contentType: fields.contentType, 'jcr:created': at, 'jcr:createdBy': wallet, 'jcr:lastModified': at, 'jcr:lastModifiedBy': wallet,
      'oak:message': fields.message, 'oak:organization': fields.organization, 'oak:proposalId': proposalId, 'oak:signature': fields.signature,
    },
  };
  if (file) {
    nodes[`${storagePath}/file`] = { 'jcr:created': at, 'jcr:primaryType': 'nt:file' };
    nodes[`${storagePath}/${FILE_CONTENT}`] = {
      'jcr:data': `[Binary: ${file.length} bytes, id=${blobId ?? `0x${file.toString('hex')}`}]`, 'jcr:lastModified': at,
      'jcr:mimeType': fields.mimeType || mimeType || 'application/octet-stream',
      'jcr:primaryType': 'oak:Resource',
    };
  }
  return nodes;
}

export function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json', ...headers }, status });
}

// Form fields of a request body: urlencoded text, or multipart FormData (its `file` part as bytes).
async function bodyFields(body) {
  if (body instanceof FormData) {
    const fields = {};
    let file = null;
    for (const [name, value] of body.entries()) {
      if (typeof value === 'string') fields[name] = value;
      else file = Buffer.from(await value.arrayBuffer());
    }
    return { fields, file };
  }
  return { fields: Object.fromEntries(new URLSearchParams(String(body ?? ''))), file: null };
}

export function consensusCluster(root, knobs = {}, { ports = PORTS } = {}) {
  const k = {
    bootstrapDropsDeletes: false, commitDelayMs: 10, commitSpacingMs: 0, commitWithoutQuorum: false, corruptStart: 'refuse', generic500: false,
    failStopAfterMs: undefined, hardCap: 100_000, limits: { backpressure: 1_000, hard: 128, maxPending: 32, spill: 64 * 1024 * 1024 }, loseCommittedOnCrash: false,
    // rateLimit: { writeRps } turns on the ingress limiter's per-wallet write bucket (keyed by X-Wallet-Address,
    // burst 2 x writeRps): 429 rate_limit_exceeded with X-RateLimit-*. Per-client and global limits stay high.
    rateLimit: null, refuseWithoutQuorum: false,
    skipDeletesOn: null, snapshotEvery: 0, stuckQueue: false, voteDelayMs: 20, ...knobs,
  };
  const members = [0, 1, 2].map((id) => ({
    applied: new Map(), corrupt: false, deferredVotes: [], frozen: false, id, logIdx: 0, paused: false, store: new Map(), up: true, wiped: false,
  }));
  const log = [];
  const queue = new Map();
  let pendingLocal = [];
  let leader = 0;
  let counter = 0;
  let nextCommitAt = 0;
  let snapshotTaken = false;
  const registered = new Set();
  const counters = { finalized: 0, overloadRejects: 0 };
  const buckets = new Map();
  const takeToken = (wallet) => {
    const now = Date.now();
    const burst = 2 * k.rateLimit.writeRps;
    const bucket = buckets.get(wallet) ?? { at: now, tokens: burst };
    bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) / 1_000) * k.rateLimit.writeRps);
    bucket.at = now;
    buckets.set(wallet, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };
  const calls = [];
  const pidFile = (id) => path.join(root, 'pids', `validator-${id}.pid`);
  const logFile = (id) => path.join(root, 'logs', `validator-${id}.log`);
  const logLine = (id, line) => appendFileSync(logFile(id), `${new Date().toISOString()} ${line}\n`);
  mkdirSync(path.join(root, 'pids'), { recursive: true });
  mkdirSync(path.join(root, 'logs'), { recursive: true });
  for (const id of [0, 1, 2]) {
    writeFileSync(pidFile(id), String(process.pid));
    logLine(id, `INFO boot validator-${id}`);
  }

  const available = (member) => member.up && !member.paused;
  const vote = (entry, member) => {
    if (!member.up) return;
    if (member.paused) {
      member.deferredVotes.push(entry);
      return;
    }
    entry.votes.add(member.id);
    if (entry.votes.size >= 2 && !entry.acked) {
      entry.acked = true;
      counters.finalized += 1;
    }
  };
  const applyEntry = (member, entry, { skipDeletes = false } = {}) => {
    if (member.applied.has(entry.id)) return;
    if (entry.kind === 'delete' && skipDeletes) return;
    if (entry.kind === 'write') for (const [nodePath, props] of Object.entries(entry.nodes)) member.store.set(nodePath, props);
    else for (const key of [...member.store.keys()]) if (key === entry.path || key.startsWith(`${entry.path}/`)) member.store.delete(key);
    member.applied.set(entry.id, { appliedAt: entry.appliedAt, kind: entry.kind, path: entry.path });
    setTimeout(() => vote(entry, member), k.voteDelayMs);
  };
  const catchUp = (member, options = {}) => {
    if (!available(member) || leader === null || member.frozen) return;
    for (let index = member.logIdx; index < log.length; index += 1) applyEntry(member, log[index], options);
    member.logIdx = log.length;
  };
  const elect = () => {
    if (leader !== null && members[leader].up) return;
    const candidates = members.filter(available);
    if (candidates.length < 2) {
      leader = null;
      return;
    }
    leader = candidates.sort((a, b) => (b.logIdx - a.logIdx) || (a.id - b.id))[0].id;
    for (const member of members) catchUp(member);
  };
  const commit = (entry) => {
    if (entry.leader !== leader || !members[entry.leader]?.up || !pendingLocal.includes(entry)) return;
    const followers = members.filter((member) => member.id !== leader && available(member));
    if (followers.length === 0 && !k.commitWithoutQuorum) {
      entry.waiting = true;
      return;
    }
    entry.waiting = false;
    entry.committed = true;
    pendingLocal = pendingLocal.filter((other) => other !== entry);
    log.push(entry);
    catchUp(members[leader]);
    for (const follower of followers) catchUp(follower);
    if (k.snapshotEvery && log.length % k.snapshotEvery === 0) {
      snapshotTaken = true;
      for (const member of members.filter(available)) logLine(member.id, `INFO SnapshotService - 📸 Snapshot written: applied ${log.length}, term 1, head x, 0 durability entries`);
    }
  };
  const down = (id) => {
    const member = members[id];
    member.up = false;
    member.paused = false;
    rmSync(pidFile(id), { force: true });
    if (leader === id) {
      leader = null;
      queue.clear();
      pendingLocal = [];
      if (k.loseCommittedOnCrash && log.length) {
        const lost = log.pop();
        for (const other of members) {
          if (other.applied.delete(lost.id) && lost.kind === 'write') for (const nodePath of Object.keys(lost.nodes)) other.store.delete(nodePath);
          other.logIdx = Math.min(other.logIdx, log.length);
        }
      }
    }
  };
  const start = (id) => {
    const member = members[id];
    if (member.corrupt && k.corruptStart === 'refuse') {
      logLine(id, 'ERROR AeronConsensusEngine - Snapshot load failed - cannot start with inconsistent state');
      return { exitCode: 1, member: id, pidAfter: null };
    }
    member.up = true;
    writeFileSync(pidFile(id), String(process.pid));
    if (member.wiped) {
      logLine(id, `INFO AeronConsensusEngine - Aeron Cluster service starting - Dir: ${root}/validator-${id}/aeron-cluster-node-${id}/cluster, Role: FOLLOWER, Snapshot: none`);
      logLine(id, 'INFO AeronConsensusEngine - Starting fresh (no snapshot)');
    } else if (member.corrupt && k.corruptStart === 'diverge') {
      logLine(id, 'INFO AeronConsensusEngine - Aeron Cluster service starting - Dir: x, Role: FOLLOWER, Snapshot: present');
      member.frozen = true;
    } else {
      logLine(id, `INFO AeronConsensusEngine - Aeron Cluster service starting - Dir: x, Role: FOLLOWER, Snapshot: ${snapshotTaken && !member.corrupt ? 'present' : 'none'}`);
    }
    elect();
    catchUp(member, { skipDeletes: (member.wiped && k.bootstrapDropsDeletes) || k.skipDeletesOn === id });
    member.wiped = false;
    return { exitCode: 0, member: id, pidAfter: process.pid };
  };
  const resume = (id) => {
    const member = members[id];
    member.paused = false;
    const deferred = member.deferredVotes;
    member.deferredVotes = [];
    for (const entry of deferred) vote(entry, member);
    elect();
    catchUp(member);
    for (const entry of [...pendingLocal]) if (entry.waiting) commit(entry);
  };
  const childrenOf = (store, prefix) => [...new Set([...store.keys()].filter((key) => key.startsWith(`${prefix}/`)).map((key) => key.slice(prefix.length + 1).split('/')[0]))].sort();

  const fetchImpl = async (url, init = {}) => {
    const target = new URL(url);
    const id = ports.indexOf(Number(target.port));
    const member = members[id];
    if (!member || !member.up) throw new Error('connection refused');
    if (member.paused) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    elect();
    const route = target.pathname;
    calls.push(`${init.method ?? 'GET'} ${id}${route}`);
    const isLeader = id === leader;
    const leaderUrl = leader === null ? null : `http://localhost:${ports[leader]}`;
    if (route === '/health') return json({ clusterHealthy: leader !== null, currentRole: isLeader ? 'LEADER' : 'FOLLOWER' });
    if (route === '/v1/consensus/status') return json({ currentLeader: leaderUrl, currentRole: isLeader ? 'LEADER' : 'FOLLOWER' });
    if (route === '/v1/blockchain/config') return json({ mode: 'mock', settlement: 'simulated' });
    if (route === '/v1/config') {
      return json({
        contractVersion: 'config.v1',
        pids: [
          {
            attributes: [
              { id: 'max.pending.messages', value: k.limits.maxPending }, { id: 'backpressure.timeout.ms', value: k.limits.backpressure },
              { id: 'hard.max.pending.proposals', value: k.limits.hard }, { id: 'payload.spill.max.bytes', value: k.limits.spill },
            ],
            pid: 'org.apache.jackrabbit.oak.segment.consensus.queue.ProposalQueueTuningConfig',
          },
          { attributes: [{ id: 'snapshotEntryInterval', value: k.snapshotEvery || 10_000 }, { id: 'snapshotIntervalMs', value: 600_000 }], pid: 'org.apache.jackrabbit.oak.segment.consensus.aeron.AeronClusterConfig' },
          // Served only with the rateLimit knob, so a suite that adds its own limiter pid (harness-coverage) is read as is.
          ...(k.rateLimit ? [{
            attributes: [
              { id: 'enabled', value: true }, { id: 'requests.per.second', value: 5_000 }, { id: 'burst.size', value: 5_000 },
              { id: 'global.rps', value: 5_000 }, { id: 'write.rps', value: k.rateLimit.writeRps },
            ],
            pid: 'org.apache.jackrabbit.oak.segment.http.server.RateLimiterTuningConfig',
          }] : []),
        ],
      });
    }
    if (route === '/v1/register-client') {
      registered.add(String((await bodyFields(init.body)).fields.walletAddress).toLowerCase());
      return json({ status: 'registered' });
    }
    if (route === '/v1/propose-write' || route === '/v1/propose-delete') {
      if (!isLeader) return json({ code: 'wrong_leader' }, 307, { location: `${leaderUrl}${route}` });
      const walletHeader = new Headers(init.headers ?? {}).get('x-wallet-address');
      if (k.rateLimit && walletHeader && !takeToken(walletHeader.toLowerCase())) {
        return json({ code: 'rate_limit_exceeded', error: 'Too many requests. Please retry later.' }, 429, { 'x-ratelimit-limit': String(k.rateLimit.writeRps), 'x-ratelimit-remaining': '0' });
      }
      const { fields, file } = await bodyFields(init.body);
      const wallet = String(fields.walletAddress).toLowerCase();
      if (!registered.has(wallet)) return json({ code: 'wallet_not_registered' }, 403);
      // The validator checks quorum before admission (real run, jar 0feb542bb8): 503 service_unavailable.
      if (k.refuseWithoutQuorum && members.filter((other) => other.id !== leader && available(other)).length === 0) {
        const body = { error: 'Cluster unhealthy: no_quorum. Please retry in a few seconds.', status: 503, success: false };
        return json(k.refuseWithoutQuorum === 'uncoded' ? body : { code: 'service_unavailable', ...body }, 503);
      }
      const proposalId = String(fields.proposalId).toLowerCase();
      if (member.applied.has(proposalId) || queue.has(proposalId)) return json({ answeredFrom: 'replicated-state', code: 'duplicate_proposal' }, 409);
      const pending = [...queue.values()].filter((entry) => !entry.acked).length;
      counter += 1;
      if (k.generic500 && pending > 0 && counter % 5 === 0) return json({ error: 'Test write failed: boom' }, 500);
      if (pending >= k.hardCap) {
        counters.overloadRejects += 1;
        return json({ code: 'queue_overloaded', error: 'Proposal queue overloaded. Retry in a few seconds.' }, 503);
      }
      const entry = { acked: false, appliedAt: 1_700_000_000_000 + counter, committed: false, id: proposalId, leader, votes: new Set() };
      if (route === '/v1/propose-delete') {
        if (!fields.contentPath.includes(`/${wallet}/`)) return json({ code: 'not_namespace_owner' }, 403);
        Object.assign(entry, { kind: 'delete', path: fields.contentPath });
      } else {
        const name = `${fields.contentType}-${Date.now()}${counter}-${proposalId.slice(2, 10)}`;
        const storagePath = `/oak-chain/${wallet.slice(2, 4)}/${wallet.slice(4, 6)}/${wallet.slice(6, 8)}/${wallet}/${fields.organization}/content/${collectionOf(fields.contentType)}/${name}`;
        Object.assign(entry, { kind: 'write', nodes: recordNodes(storagePath, { appliedAt: entry.appliedAt, fields, file, proposalId, wallet }), path: storagePath });
      }
      queue.set(proposalId, entry);
      pendingLocal.push(entry);
      const at = Math.max(Date.now(), nextCommitAt) + k.commitSpacingMs;
      nextCommitAt = at;
      setTimeout(() => commit(entry), at - Date.now() + k.commitDelayMs);
      return json({ operationId: proposalId, proposalId, state: 'PENDING', storagePath: entry.kind === 'write' ? entry.path : undefined }, 202);
    }
    if (route === '/api/explore') {
      const nodePath = target.searchParams.get('path');
      const children = childrenOf(member.store, nodePath);
      if (member.store.has(nodePath)) return json({ children, properties: member.store.get(nodePath) });
      return children.length ? json({ children, properties: {} }) : json({ error: 'Node not found' }, 404);
    }
    if (route === '/v1/ops/snapshots/queue') {
      const pending = isLeader ? [...queue.values()].filter((entry) => !entry.acked).length + (k.stuckQueue && counter > 0 ? 3 : 0) : 0;
      return json({
        contractVersion: 'ops.v1',
        data: {
          backpressurePendingCount: pending, batchQueueSize: 0, payloadOverloadRejectCount: isLeader ? counters.overloadRejects : 0, payloadSpoolBytes: 0, pendingCount: pending,
          totalFinalizedCountLifetime: isLeader ? counters.finalized : 0,
        },
      });
    }
    const opId = decodeURIComponent(route.split('/')[route.startsWith('/v1/proposals/') ? 3 : 4] ?? '').toLowerCase();
    if (route.startsWith('/v1/ops/operations/') || (route.startsWith('/v1/proposals/') && route.endsWith('/status'))) {
      const status = route.endsWith('/status');
      if (isLeader && queue.has(opId)) {
        const entry = queue.get(opId);
        return json({ durabilityState: entry.acked ? 'ACKED' : 'PENDING', sourceState: 'PROCESSED', state: status ? 'PROCESSED' : (entry.acked ? 'COMMITTED' : 'PROCESSING') });
      }
      if (member.applied.has(opId)) {
        const applied = member.applied.get(opId);
        return json({ answeredFrom: 'replicated-state', appliedAt: applied.appliedAt, durabilityState: 'UNKNOWN', path: applied.path, sourceState: 'APPLIED', state: status ? 'PROCESSED' : 'COMMITTED' });
      }
      return json({ error: 'Operation not found' }, 404);
    }
    if (route === '/v1/gc/status') return json({ binary: null, segment: null });
    if (route.startsWith('/api/blob/')) {
      const id = decodeURIComponent(route.slice('/api/blob/'.length));
      if (!/^0x([0-9a-f]{2})+$/.test(id)) return json({ code: 'not_found', error: 'Blob not found' }, 404);
      return new Response(Buffer.from(id.slice(2), 'hex'), { headers: { 'content-type': 'application/octet-stream' }, status: 200 });
    }
    return json({ error: 'not found' }, 404);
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
      const member = members[node.id];
      if (!available(member)) return { error: 'connection refused', id: node.id, ok: false, url: node.url };
      const entries = [...member.store.entries()].sort(([a], [b]) => a.localeCompare(b));
      return { export: { canonicalSha256: sha256(JSON.stringify(entries)), format: EXPORT_FORMAT, trees: { '/': treeOf(member.store) }, unreadableBinaries: [] }, id: node.id, ok: true, url: node.url };
    }),
  };

  const faultLog = [];
  const faults = () => ({
    async member(action, id) {
      faultLog.push(`${action} ${id}`);
      if (action === 'kill' || action === 'stop') {
        down(id);
        return { exitCode: 0, member: id, pidAfter: null };
      }
      if (action === 'pause') {
        if (!members[id].up) return { exitCode: 1, member: id };
        members[id].paused = true;
        members[id].pausedAt = Date.now();
        return { exitCode: 0, member: id, pidAfter: process.pid };
      }
      if (action === 'resume') {
        // Aeron liveness: a member stopped longer than the service interval fail-stops once resumed.
        if (k.failStopAfterMs !== undefined && members[id].paused && Date.now() - members[id].pausedAt > k.failStopAfterMs) {
          resume(id);
          logLine(id, 'ERROR AeronClusterFailureCoordinator - ConductorServiceTimeoutException: FATAL - service interval exceeded: timeout=10s');
          down(id);
          elect();
          return { exitCode: 0, member: id, pidAfter: null };
        }
        resume(id);
        return { exitCode: 0, member: id, pidAfter: process.pid };
      }
      if (action === 'start') return start(id);
      throw new Error(`unknown action ${action}`);
    },
  });

  const storeCalls = [];
  const storeOps = () => ({
    async corruptSnapshot(id, { bytes, mode }) {
      storeCalls.push(`corrupt ${id}`);
      if (members[id].up) throw new Error(`member ${id} is running`);
      if (!snapshotTaken) return { corrupted: null, entries: [], files: [], snapshot: null, tool: { exitCode: 0 } };
      members[id].corrupt = true;
      const file = `${root}/validator-${id}/aeron-cluster-node-${id}/archive/3-0.rec`;
      return { corrupted: { after: { sha256: 'b', size: bytes }, before: { sha256: 'a', size: 65_536 }, bytes, file, mode }, files: [file], snapshot: { logPosition: 4_096, recordingId: 3, serviceId: 0 } };
    },
    async inventory(id) {
      return { bytes: members[id].store.size * 100, count: members[id].store.size };
    },
    async wipe(id) {
      storeCalls.push(`wipe ${id}`);
      const member = members[id];
      if (member.up) throw new Error(`Refusing wipe on member ${id}: it is running`);
      const before = { bytes: member.store.size * 100 + 10, count: member.store.size + 1 };
      Object.assign(member, { applied: new Map(), corrupt: false, frozen: false, logIdx: 0, store: new Map(), wiped: true });
      return { after: { bytes: 10, count: 1 }, before, kept: ['validator-keystore.properties'], member: id, removed: ['config', 'segmentstore', `aeron-cluster-node-${id}`] };
    },
  });

  return { calls, counters, exporter, faultLog, faults, fetchImpl, log, members, ports, state: () => ({ leader }), storeCalls, storeOps };
}
