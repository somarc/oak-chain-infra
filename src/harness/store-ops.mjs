// Destructive store operations for class D campaigns (charter §3.3: erase a follower, corrupt a
// snapshot). Every operation re-checks, right before it touches the disk:
//   1. the runtime root is disposable (classifyRoot: inside ~/oak-chain-charter/ or marked) and is
//      not the live legacy root, whatever flags the run was given;
//   2. the member directory is <root>/validator-<id>, physically inside the root (no symlink escape);
//   3. the member is down: no live process from its pid file and nothing listening on its HTTP port.
// It never stops or starts a member; the fault controller does that.
//
// Layout (oak-segment-consensus): the Oak Segment store and its config live in <root>/validator-<id>;
// the Aeron cluster state in <store>/aeron-cluster-node-<id>/cluster (recording.log) and the archive
// with the log and snapshot recordings in <store>/aeron-cluster-node-<id>/archive (<recordingId>-<base>.rec).
// The validator's snapshot (SnapshotService) carries the applied position, term, head RecordId and the
// durability tally, not the content: content comes from the store and the log replayed after it.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { open, readdir, readFile, realpath, rm, stat, truncate } from 'node:fs/promises';
import path from 'node:path';

import { classifyRoot, launchedJarPath, processState } from './target.mjs';

// What a single-member wipe keeps: the node wallet keystore (start-cluster.sh --fresh keeps it too) and
// the post-quantum ingress identity (its public key is listed in the cluster's trusted keys file).
export const WIPE_KEEP = Object.freeze(['validator-keystore.properties', 'pq-identity.properties']);

async function sha256(file) {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex');
  } catch (_error) {
    return null;
  }
}

export async function listTree(dir, { max = 2_000 } = {}) {
  const files = [];
  let bytes = 0;
  let truncated = false;
  async function walk(current, rel) {
    let entries = [];
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (_error) {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const relative = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, relative);
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => null);
        if (!info) continue;
        bytes += info.size;
        if (files.length < max) files.push({ mtime: info.mtime.toISOString(), path: relative, size: info.size });
        else truncated = true;
      }
    }
  }
  await walk(dir, '');
  return { bytes, count: files.length, files, truncated };
}

// Parse `ClusterTool <dir> recording-log` output: every Entry{key=value, ...}.
export function parseRecordingLog(text) {
  const entries = [];
  for (const match of String(text ?? '').matchAll(/Entry\{([^}]*)\}/g)) {
    const fields = Object.fromEntries(match[1].split(/,\s*/).map((pair) => {
      const at = pair.indexOf('=');
      return at < 0 ? [pair.trim(), ''] : [pair.slice(0, at).trim(), pair.slice(at + 1).trim()];
    }));
    entries.push({
      entryIndex: Number(fields.entryIndex ?? NaN),
      isValid: fields.isValid !== 'false',
      leadershipTermId: Number(fields.leadershipTermId ?? NaN),
      logPosition: Number(fields.logPosition ?? NaN),
      recordingId: Number(fields.recordingId ?? NaN),
      serviceId: Number(fields.serviceId ?? NaN),
      type: /^(1|SNAPSHOT)$/i.test(fields.type ?? '') ? 'SNAPSHOT' : (/^(0|TERM)$/i.test(fields.type ?? '') ? 'TERM' : String(fields.type ?? '')),
    });
  }
  return entries;
}

// The latest valid snapshot of the clustered service (serviceId 0, the validator's SnapshotService).
export function latestServiceSnapshot(entries) {
  return entries
    .filter((entry) => entry.type === 'SNAPSHOT' && entry.isValid && entry.serviceId === 0 && Number.isFinite(entry.recordingId))
    .sort((a, b) => (a.logPosition - b.logPosition) || (a.entryIndex - b.entryIndex))
    .at(-1) ?? null;
}

export function createStoreOps(target, { env = process.env, execFileImpl = execFile, run } = {}) {
  const memberDir = (id) => path.join(target.runtimeRoot, `validator-${id}`);

  async function guard(id, action) {
    const rootClass = classifyRoot(target.runtimeRoot, { env, home: target.home });
    if (target.isLegacyRoot || !rootClass.disposable) {
      throw new Error(`Refusing ${action} on member ${id}: ${target.runtimeRoot} is not a disposable root (${target.isLegacyRoot ? 'long-lived legacy root' : rootClass.reason})`);
    }
    const node = target.nodes[id];
    if (!node) throw new Error(`Refusing ${action}: no member ${id}`);
    const dir = memberDir(id);
    let physicalDir;
    let physicalRoot;
    try {
      [physicalDir, physicalRoot] = await Promise.all([realpath(dir), realpath(target.runtimeRoot)]);
    } catch (error) {
      throw new Error(`Refusing ${action} on member ${id}: ${error.message}`);
    }
    if (path.dirname(physicalDir) !== physicalRoot || path.basename(physicalDir) !== `validator-${id}`) {
      throw new Error(`Refusing ${action}: ${dir} resolves to ${physicalDir}, outside ${physicalRoot}`);
    }
    const proc = await processState(node);
    let alive = false;
    if (proc.pid) {
      try {
        process.kill(proc.pid, 0);
        alive = true;
      } catch (_error) {
        alive = false;
      }
    }
    if (alive || proc.listenerPids.length > 0) {
      throw new Error(`Refusing ${action} on member ${id}: it is running (pid ${proc.pid ?? '-'}, listeners ${proc.listenerPids.join(',') || 'none'}); stop it first`);
    }
    return { dir: physicalDir, rootClass };
  }

  async function inventory(id) {
    return listTree(memberDir(id));
  }

  // Erase a stopped member's store: everything in validator-<id> except WIPE_KEEP.
  async function wipe(id, { keep = WIPE_KEEP } = {}) {
    const { dir, rootClass } = await guard(id, 'wipe');
    const before = await listTree(dir);
    const removed = [];
    const kept = [];
    for (const entry of await readdir(dir)) {
      if (keep.includes(entry)) {
        kept.push(entry);
        continue;
      }
      await rm(path.join(dir, entry), { force: true, recursive: true });
      removed.push(entry);
    }
    const after = await listTree(dir);
    const record = { after: { bytes: after.bytes, count: after.count }, before: { bytes: before.bytes, count: before.count }, dir, kept, member: id, removed, rootClass: rootClass.kind };
    await run?.event('store.wipe', record);
    return { ...record, afterFiles: after.files, beforeFiles: before.files };
  }

  function clusterTool(clusterDir) {
    const java = target.launch?.OAK_JAVA_HOME ? path.join(target.launch.OAK_JAVA_HOME, 'bin', 'java') : 'java';
    const jar = launchedJarPath(target).path;
    // Agrona needs jdk.internal.misc on JDK 17+, as the validators get it; without it ClusterTool exits 1.
    const args = ['--add-opens=java.base/jdk.internal.misc=ALL-UNNAMED', '-cp', jar, 'io.aeron.cluster.ClusterTool', clusterDir, 'recording-log'];
    return new Promise((resolve) => {
      execFileImpl(java, args, { timeout: 60_000 }, (error, stdout, stderr) => {
        resolve({ args, exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0, java, stderr: String(stderr ?? '').slice(-2_000), stdout: String(stdout ?? '') });
      });
    });
  }

  // The member's latest service snapshot: its recording-log entry and its archive segment files.
  async function findSnapshot(id) {
    const { dir } = await guard(id, 'snapshot lookup');
    const base = path.join(dir, `aeron-cluster-node-${id}`);
    const clusterDir = path.join(base, 'cluster');
    const archiveDir = path.join(base, 'archive');
    const tool = await clusterTool(clusterDir);
    const entries = parseRecordingLog(tool.stdout);
    const snapshot = latestServiceSnapshot(entries);
    let files = [];
    if (snapshot) {
      const names = await readdir(archiveDir).catch(() => []);
      files = names.filter((name) => name.startsWith(`${snapshot.recordingId}-`) && name.endsWith('.rec'))
        .sort((a, b) => Number(a.split('-')[1].split('.')[0]) - Number(b.split('-')[1].split('.')[0]))
        .map((name) => path.join(archiveDir, name));
    }
    const result = { archiveDir, clusterDir, entries, files, snapshot, tool: { args: tool.args, exitCode: tool.exitCode, stderr: tool.stderr } };
    await run?.event('store.snapshot.find', { archiveDir, clusterDir, files, member: id, snapshot, toolExit: tool.exitCode });
    return result;
  }

  // Corrupt the first segment file of the latest service snapshot: `truncate` cuts it to `bytes`
  // (a partial frame), `flip` inverts `bytes` bytes starting at offset 64 (inside the first frame's data).
  async function corruptSnapshot(id, { bytes = 96, mode = 'truncate' } = {}) {
    const found = await findSnapshot(id);
    if (!found.snapshot || found.files.length === 0) return { ...found, corrupted: null };
    await guard(id, 'snapshot corruption');
    const file = found.files[0];
    if (path.dirname(file) !== found.archiveDir) throw new Error(`Refusing to corrupt ${file}: not in ${found.archiveDir}`);
    const before = { sha256: await sha256(file), size: (await stat(file)).size };
    if (mode === 'flip') {
      const handle = await open(file, 'r+');
      try {
        const buffer = Buffer.alloc(bytes);
        await handle.read(buffer, 0, bytes, 64);
        for (let index = 0; index < buffer.length; index += 1) buffer[index] ^= 0xff;
        await handle.write(buffer, 0, bytes, 64);
      } finally {
        await handle.close();
      }
    } else {
      await truncate(file, bytes);
    }
    const after = { sha256: await sha256(file), size: (await stat(file)).size };
    const corrupted = { after, before, bytes, file, mode };
    await run?.event('store.snapshot.corrupt', { member: id, ...corrupted });
    return { ...found, corrupted };
  }

  return { corruptSnapshot, findSnapshot, inventory, memberDir, wipe };
}
