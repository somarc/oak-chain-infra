// Abort guard (charter §4.2, §9 component 8) for destructive (class D) campaigns: sampled while the
// scenario runs, it trips with one named reason the first time a limit is crossed. The scenario
// checks it between steps (and a traffic generator before every attempt), stops mutating, records
// the reason as a FAIL and keeps the evidence. The guard never signals or restarts anything itself.
//
// Leader view (every intervalMs): /health of every member.
//   two-leaders   two LEADERs in `twoLeaderSamples` consecutive samples (default 2)
//   no-leader     no LEADER for more than noLeaderMs (default 90 s)
// Host and processes (every resourceIntervalMs; the runtime root's size every rootSizeIntervalMs):
//   disk-free     free disk under the runtime root below diskFreeMinBytes (10 GiB)
//   root-growth   runtime root grown by more than growthMaxBytes since the guard started (5 GiB)
//   rss           combined validator RSS above rssMaxFraction of host RAM (45%) for rssSustainMs (2 min)
//   swap          swap use grown by more than swapGrowthMaxBytes (1 GiB) within swapWindowMs (5 min)
//   cpu           combined validator CPU above cpuMaxPercent (600%) for cpuSustainMs (2 min)
//   validator-exit  with processDeath: a member's process exited or was replaced (campaigns that plan no fault)
// Missing data never counts as healthy: a guard that never obtained a resource sample reports so.

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';

const GIB = 1024 ** 3;
const exec = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const GUARD_DEFAULTS = Object.freeze({
  cpuMaxPercent: 600,
  cpuSustainMs: 120_000,
  diskFreeMinBytes: 10 * GIB,
  growthMaxBytes: 5 * GIB,
  intervalMs: 1_000,
  noLeaderMs: 90_000,
  processDeath: false,
  resourceIntervalMs: 5_000,
  rootSizeIntervalMs: 30_000,
  rssMaxFraction: 0.45,
  rssSustainMs: 120_000,
  swapGrowthMaxBytes: GIB,
  swapWindowMs: 300_000,
  twoLeaderSamples: 2,
});

export class GuardAbort extends Error {
  constructor(trip) {
    super(`abort guard tripped: ${trip.reason} (${trip.detail})`);
    this.trip = trip;
  }
}

async function quiet(command, args, timeout = 10_000) {
  try {
    const { stdout } = await exec(command, args, { timeout });
    return String(stdout);
  } catch (_error) {
    return null;
  }
}

const parseBytes = (text) => {
  const match = /([0-9.]+)\s*([KMGT])?/i.exec(String(text ?? ''));
  if (!match) return null;
  const unit = { G: GIB, K: 1024, M: 1024 ** 2, T: 1024 ** 4 }[String(match[2] ?? '').toUpperCase()] ?? 1;
  return Math.round(Number(match[1]) * unit);
};

// The real sampler: validator pids from their pid files, `ps` RSS and CPU, `df` free space under the
// runtime root, `du` of the root (when asked), macOS `sysctl vm.swapusage`, and each validator's open
// file descriptors (`lsof -nP -p <pid>`, when asked: the soak's FD slope). Any value it cannot read is null.
export async function sampleHostResources(target, { includeFds = false, includeRootSize = false } = {}) {
  const members = await Promise.all(target.nodes.map(async (node) => {
    let pid = null;
    try {
      pid = Number(String(await readFile(node.pidFile, 'utf8')).trim()) || null;
    } catch (_error) {
      pid = null;
    }
    return { id: node.id, pid };
  }));
  const pids = members.map((member) => member.pid).filter(Boolean);
  const ps = pids.length ? await quiet('ps', ['-o', 'pid=,rss=,%cpu=', '-p', pids.join(',')]) : '';
  const rows = new Map(String(ps ?? '').trim().split('\n').filter(Boolean).map((line) => {
    const [pid, rss, cpu] = line.trim().split(/\s+/).map(Number);
    return [pid, { cpuPercent: cpu, rssBytes: rss * 1024 }];
  }));
  for (const member of members) Object.assign(member, { alive: rows.has(member.pid), ...(rows.get(member.pid) ?? { cpuPercent: null, rssBytes: null }) });
  if (includeFds) {
    await Promise.all(members.map(async (member) => {
      const lsof = member.alive ? await quiet('lsof', ['-nP', '-p', String(member.pid)], 30_000) : null;
      const lines = lsof === null ? 0 : String(lsof).trim().split('\n').filter(Boolean).length;
      member.fdCount = lines > 1 ? lines - 1 : null;
    }));
  }
  const df = await quiet('df', ['-k', target.runtimeRoot]);
  const dfLine = String(df ?? '').trim().split('\n').at(-1)?.trim().split(/\s+/);
  const diskFreeBytes = dfLine && Number.isFinite(Number(dfLine[3])) ? Number(dfLine[3]) * 1024 : null;
  const du = includeRootSize ? await quiet('du', ['-sk', target.runtimeRoot], 60_000) : null;
  const rootBytes = du && Number.isFinite(Number(du.trim().split(/\s+/)[0])) ? Number(du.trim().split(/\s+/)[0]) * 1024 : null;
  const swap = await quiet('sysctl', ['-n', 'vm.swapusage']);
  const swapUsedBytes = swap && /used\s*=\s*([0-9.]+[KMGT]?)/i.test(swap) ? parseBytes(/used\s*=\s*([0-9.]+[KMGT]?)/i.exec(swap)[1]) : null;
  return { diskFreeBytes, hostMemoryBytes: os.totalmem(), members, rootBytes, swapUsedBytes };
}

// Pure evaluation of one resource sample against the thresholds, given the guard's memory (`state`).
// Returns a trip ({ reason, detail }) or null; updates the sustained-condition clocks in `state`.
export function evaluateResources(sample, state, thresholds, now) {
  const t = thresholds;
  if (typeof sample.diskFreeBytes === 'number' && sample.diskFreeBytes < t.diskFreeMinBytes) {
    return { detail: `${(sample.diskFreeBytes / GIB).toFixed(2)} GiB free < ${(t.diskFreeMinBytes / GIB).toFixed(2)} GiB`, reason: 'disk-free' };
  }
  if (typeof sample.rootBytes === 'number') {
    state.rootBaseline ??= sample.rootBytes;
    const growth = sample.rootBytes - state.rootBaseline;
    state.maxRootGrowth = Math.max(state.maxRootGrowth ?? 0, growth);
    if (growth > t.growthMaxBytes) return { detail: `runtime root grew ${(growth / GIB).toFixed(2)} GiB > ${(t.growthMaxBytes / GIB).toFixed(2)} GiB`, reason: 'root-growth' };
  }
  const rss = sample.members.reduce((sum, member) => sum + (member.rssBytes ?? 0), 0);
  const cpu = sample.members.reduce((sum, member) => sum + (member.cpuPercent ?? 0), 0);
  state.maxRss = Math.max(state.maxRss ?? 0, rss);
  state.maxCpu = Math.max(state.maxCpu ?? 0, cpu);
  const sustained = (key, over, sustainMs) => {
    if (!over) {
      state[key] = null;
      return false;
    }
    state[key] ??= now;
    return now - state[key] >= sustainMs;
  };
  if (sample.hostMemoryBytes && sustained('rssSince', rss > t.rssMaxFraction * sample.hostMemoryBytes, t.rssSustainMs)) {
    return { detail: `combined validator RSS ${(rss / GIB).toFixed(2)} GiB > ${Math.round(t.rssMaxFraction * 100)}% of host RAM for ${t.rssSustainMs / 1_000}s`, reason: 'rss' };
  }
  if (sustained('cpuSince', cpu > t.cpuMaxPercent, t.cpuSustainMs)) {
    return { detail: `combined validator CPU ${Math.round(cpu)}% > ${t.cpuMaxPercent}% for ${t.cpuSustainMs / 1_000}s`, reason: 'cpu' };
  }
  if (typeof sample.swapUsedBytes === 'number') {
    state.swap = [...(state.swap ?? []).filter((entry) => now - entry.at <= t.swapWindowMs), { at: now, used: sample.swapUsedBytes }];
    const growth = sample.swapUsedBytes - Math.min(...state.swap.map((entry) => entry.used));
    state.maxSwapGrowth = Math.max(state.maxSwapGrowth ?? 0, growth);
    if (growth > t.swapGrowthMaxBytes) return { detail: `swap grew ${(growth / GIB).toFixed(2)} GiB within ${t.swapWindowMs / 1_000}s`, reason: 'swap' };
  }
  if (t.processDeath && state.pids) {
    const gone = sample.members.filter((member) => state.pids[member.id] && (member.pid !== state.pids[member.id] || member.alive === false));
    if (gone.length) return { detail: `member(s) ${gone.map((member) => `${member.id} (pid ${state.pids[member.id]} → ${member.alive === false ? 'exited' : member.pid ?? 'none'})`).join(', ')}`, reason: 'validator-exit' };
  }
  return null;
}

// Start sampling. `sampleResources(target, { includeRootSize })` replaces the host sampler (unit tests).
export function startGuard({ http, run, sampleResources = sampleHostResources, target, thresholds = {} }) {
  const t = { ...GUARD_DEFAULTS, ...Object.fromEntries(Object.entries(thresholds).filter(([, value]) => value !== undefined && value !== null)) };
  const started = Date.now();
  const state = { leaderSamples: 0, lastLeaderAt: started, maxLeaderless: 0, resourceSamples: 0, twoLeaderStreak: 0 };
  let trip = null;
  let stopped = false;
  let lastResourceAt = 0;
  let lastRootAt = 0;

  const tripWith = async (reason, detail, sample) => {
    if (trip) return;
    trip = { at: new Date().toISOString(), afterMs: Date.now() - started, detail, reason };
    await run?.event('guard.trip', { ...trip, sample });
  };

  async function leaderTick() {
    const views = await Promise.all(target.nodes.map(async (node) => {
      const response = await http.request(`${node.url}/health`, { timeout: Math.min(1_500, t.intervalMs * 1.5) });
      return { id: node.id, role: String(response.json?.currentRole ?? '').toUpperCase() || null, status: response.status };
    }));
    const now = Date.now();
    const leaders = views.filter((view) => view.role === 'LEADER').map((view) => view.id);
    state.leaderSamples += 1;
    state.twoLeaderStreak = leaders.length > 1 ? state.twoLeaderStreak + 1 : 0;
    if (leaders.length > 0) state.lastLeaderAt = now;
    state.maxLeaderless = Math.max(state.maxLeaderless, now - state.lastLeaderAt);
    await run?.appendSample({ at: new Date(now).toISOString(), kind: 'guard.leader', leaders, views });
    if (state.twoLeaderStreak >= t.twoLeaderSamples) await tripWith('two-leaders', `members ${leaders.join(',')} report LEADER in ${state.twoLeaderStreak} consecutive samples`, views);
    else if (now - state.lastLeaderAt > t.noLeaderMs) await tripWith('no-leader', `no LEADER for ${Math.round((now - state.lastLeaderAt) / 1_000)}s > ${t.noLeaderMs / 1_000}s`, views);
  }

  async function resourceTick() {
    const now = Date.now();
    const includeRootSize = now - lastRootAt >= t.rootSizeIntervalMs;
    if (includeRootSize) lastRootAt = now;
    let sample;
    try {
      sample = await sampleResources(target, { includeRootSize });
    } catch (error) {
      await run?.appendSample({ at: new Date(now).toISOString(), error: error.message, kind: 'guard.resources' });
      return;
    }
    if (!sample) return;
    if (typeof sample.diskFreeBytes === 'number' || sample.members?.some((member) => typeof member.rssBytes === 'number')) state.resourceSamples += 1;
    state.minDiskFree = typeof sample.diskFreeBytes === 'number' ? Math.min(state.minDiskFree ?? Infinity, sample.diskFreeBytes) : state.minDiskFree;
    state.pids ??= Object.fromEntries((sample.members ?? []).filter((member) => member.pid && member.alive !== false).map((member) => [member.id, member.pid]));
    await run?.appendSample({ at: new Date(now).toISOString(), kind: 'guard.resources', ...sample });
    const found = evaluateResources({ members: [], ...sample }, state, t, now);
    if (found) await tripWith(found.reason, found.detail, sample);
  }

  const loop = (async () => {
    while (!stopped && !trip) {
      const tickStarted = Date.now();
      try {
        await leaderTick();
        if (!trip && tickStarted - lastResourceAt >= t.resourceIntervalMs) {
          lastResourceAt = tickStarted;
          await resourceTick();
        }
      } catch (error) {
        await run?.event('guard.error', { message: error.message });
      }
      const wait = t.intervalMs - (Date.now() - tickStarted);
      if (wait > 0 && !stopped) await sleep(wait);
    }
  })();

  return {
    thresholds: t,
    // Throws GuardAbort once tripped; call between steps and before every attempt of a generator.
    check() {
      if (trip) throw new GuardAbort(trip);
    },
    tripped: () => trip,
    async stop() {
      stopped = true;
      await loop;
      return {
        durationMs: Date.now() - started,
        leaderSamples: state.leaderSamples,
        maxCpuPercent: state.maxCpu ?? null,
        maxLeaderlessMs: state.maxLeaderless,
        maxRootGrowthBytes: state.maxRootGrowth ?? null,
        maxRssBytes: state.maxRss ?? null,
        maxSwapGrowthBytes: state.maxSwapGrowth ?? null,
        minDiskFreeBytes: Number.isFinite(state.minDiskFree) ? state.minDiskFree : null,
        resourceSamples: state.resourceSamples,
        thresholds: t,
        trip,
      };
    },
  };
}
