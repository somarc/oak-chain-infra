// Enterprise-federation 3x2 config pack (modes/mock/validators/config/fed-3x2-*.env) and its root
// guard (lifecycle/lib/fed-3x2.sh). Every run sources the pack under a temporary HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configDir = path.join(repoRoot, 'modes/mock/validators/config');
const lifecycleDir = path.join(repoRoot, 'modes/mock/validators/lifecycle');

const VARS = ['FED_3X2_ROOT', 'CLUSTER_RUNTIME_ROOT', 'PID_DIR', 'LOG_DIR', 'AERON_DIR_BASE', 'CLUSTER_WALLET_FILE', 'OAK_CLUSTER_NAME',
  'OAK_CLUSTER_SIZE', 'OAK_VALIDATOR_HTTP_BASE_PORT', 'OAK_VALIDATOR_HTTP_PORT_STEP', 'AERON_CLUSTER_BASE_PORT', 'OPS_PROXY_PORT',
  'EXTRA_JAVA_OPTS', 'FED_3X2_DIRECTORY_FILE', 'FED_3X2_ENTERPRISE_ID', 'OAK_BLOB_AWS_BUCKET', 'OAK_BLOB_AZURE_CONTAINER',
  'OAK_FEDERATION_ENTERPRISE_ID', 'OAK_FEDERATION_MODE', 'OAK_FEDERATION_REGISTRY', 'OAK_FEDERATION_DIRECTORY_FILE', 'OAK_FEDERATION_POLL_MS', 'OAK_FEDERATION_MOUNT_TOKEN',
  'OAK_SHARDING_LOCAL_PREFIXES', 'OAK_SHARDING_REMOTE_ROUTES', 'OAK_SHARDING_REMOTE_TOKEN', 'OAK_GC_ENABLED'];

// Source mock.env and one cluster file exactly as the wrappers do; print the result as JSON.
function loadPack(file, env) {
  const script = `set -euo pipefail; set -a; source "$1/mock.env"; source "$1/$2"; set +a
node -e 'const o={}; for (const k of process.argv.slice(1)) o[k]=process.env[k] ?? null; console.log(JSON.stringify(o))' ${VARS.join(' ')}`;
  const result = spawnSync('bash', ['-c', script, 'pack', configDir, file], { encoding: 'utf8', env });
  return { ...result, vars: result.status === 0 ? JSON.parse(result.stdout) : null };
}

function cleanEnv(home, extra = {}) {
  const env = { HOME: home, PATH: process.env.PATH, ...extra };
  return env;
}

function ports(vars) {
  const base = Number(vars.OAK_VALIDATOR_HTTP_BASE_PORT);
  const step = Number(vars.OAK_VALIDATOR_HTTP_PORT_STEP);
  const aeron = Number(vars.AERON_CLUSTER_BASE_PORT);
  const out = [];
  for (let node = 0; node < Number(vars.OAK_CLUSTER_SIZE); node += 1) {
    out.push(base + node * step, base + 1 + node * step);
    for (let offset = 0; offset <= 6; offset += 1) out.push(aeron + node * 100 + offset);
  }
  out.push(Number(vars.OPS_PROXY_PORT));
  return out;
}

const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
// The long-lived user cluster (HTTP 8090-8095 + standby, OPS 8787, Aeron 9000-9206) and the usual
// local services.
const RESERVED = new Set([...range(8090, 8095), 8787, ...range(9000, 9206), 8080, 8081, 8088, 8099]);

test('fed-3x2 cluster ports never overlap each other, the 3x2 pack, or the reserved local ports', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'oak-fed-pack-'));
  try {
    const a = loadPack('fed-3x2-cluster-a.env', cleanEnv(home));
    const b = loadPack('fed-3x2-cluster-b.env', cleanEnv(home));
    assert.equal(a.status, 0, a.stderr);
    assert.equal(b.status, 0, b.stderr);
    const pa = ports(a.vars);
    const pb = ports(b.vars);
    assert.equal(new Set(pa).size, pa.length, 'no overlap within cluster A');
    assert.equal(new Set(pb).size, pb.length, 'no overlap within cluster B');
    assert.deepEqual(pa.filter((p) => pb.includes(p)), [], 'no overlap between A and B');
    assert.deepEqual([...pa, ...pb].filter((p) => RESERVED.has(p)), [], 'no reserved port');
    const legacyA = loadPack('3x2-cluster-a.env', cleanEnv(home));
    const legacyB = loadPack('3x2-cluster-b.env', cleanEnv(home));
    const legacy = new Set([...ports(legacyA.vars), ...ports(legacyB.vars)]);
    assert.deepEqual([...pa, ...pb].filter((p) => legacy.has(p)), [], 'can run next to the 3x2 sharding pack');
    assert.deepEqual([legacyA.vars.OAK_SHARDING_LOCAL_PREFIXES, legacyA.vars.OAK_SHARDING_REMOTE_ROUTES], ['00-7f', '80-ff=http://127.0.0.1:8190']);
    assert.deepEqual([legacyB.vars.OAK_SHARDING_LOCAL_PREFIXES, legacyB.vars.OAK_SHARDING_REMOTE_ROUTES], ['80-ff', '00-7f=http://127.0.0.1:8090']);
    assert.deepEqual([legacyA.vars.OAK_SHARDING_REMOTE_TOKEN, legacyB.vars.OAK_SHARDING_REMOTE_TOKEN], ['validator', 'validator'], 'shard mounts send the shared token');
    assert.equal(loadPack('3x2-cluster-a.env', cleanEnv(home, { OAK_SHARDING_REMOTE_TOKEN: '' })).vars.OAK_SHARDING_REMOTE_TOKEN, '', 'an explicit empty value opts out');

    assert.equal(a.vars.OAK_VALIDATOR_HTTP_BASE_PORT, '8290');
    assert.equal(a.vars.AERON_CLUSTER_BASE_PORT, '9800');
    assert.equal(a.vars.OPS_PROXY_PORT, '8797');
    assert.equal(b.vars.OAK_VALIDATOR_HTTP_BASE_PORT, '8390');
    assert.equal(b.vars.AERON_CLUSTER_BASE_PORT, '10200');
    assert.equal(b.vars.OPS_PROXY_PORT, '8798');
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test('fed-3x2 roots live under the federation root, outside $HOME/oak-chain, and share one directory file', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'oak-fed-pack-'));
  try {
    const a = loadPack('fed-3x2-cluster-a.env', cleanEnv(home)).vars;
    const b = loadPack('fed-3x2-cluster-b.env', cleanEnv(home)).vars;
    const fedRoot = path.join(home, 'oak-chain-federation/3x2');
    assert.equal(a.FED_3X2_ROOT, fedRoot);
    assert.equal(a.CLUSTER_RUNTIME_ROOT, `${fedRoot}/cluster-a`);
    assert.equal(b.CLUSTER_RUNTIME_ROOT, `${fedRoot}/cluster-b`);
    for (const vars of [a, b]) {
      for (const key of ['CLUSTER_RUNTIME_ROOT', 'PID_DIR', 'LOG_DIR', 'AERON_DIR_BASE', 'CLUSTER_WALLET_FILE', 'FED_3X2_DIRECTORY_FILE']) {
        assert.ok(vars[key].startsWith(`${fedRoot}/`), `${key}=${vars[key]}`);
        assert.ok(!`${vars[key]}/`.startsWith(`${home}/oak-chain/`), `${key} outside $HOME/oak-chain`);
      }
      assert.equal(vars.OAK_SHARDING_LOCAL_PREFIXES, null, 'the directory replaces static shard routes');
      assert.equal(vars.OAK_SHARDING_REMOTE_ROUTES, null);
      assert.equal(vars.OAK_FEDERATION_MODE, 'mock');
      assert.equal(vars.OAK_FEDERATION_REGISTRY, 'static');
      assert.equal(vars.OAK_FEDERATION_DIRECTORY_FILE, `${fedRoot}/directory.json`);
      assert.equal(vars.OAK_FEDERATION_POLL_MS, '2000');
      assert.equal(vars.OAK_FEDERATION_MOUNT_TOKEN, 'validator', 'each enterprise mounts the other with the shared token');
      assert.equal(vars.EXTRA_JAVA_OPTS, '', 'JVM options only, and none by default');
    }
    assert.equal(a.FED_3X2_DIRECTORY_FILE, b.FED_3X2_DIRECTORY_FILE);
    assert.equal(a.FED_3X2_ENTERPRISE_ID, `0x${'a1'.repeat(32)}`);
    assert.equal(b.FED_3X2_ENTERPRISE_ID, `0x${'b2'.repeat(32)}`);
    assert.equal(a.OAK_FEDERATION_ENTERPRISE_ID, `0x${'a1'.repeat(32)}`);
    assert.equal(b.OAK_FEDERATION_ENTERPRISE_ID, `0x${'b2'.repeat(32)}`);

    // Shard routes, GC overrides and JVM options from the shell never reach a federation cluster.
    const shell = { EXTRA_JAVA_OPTS: '-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005',
      OAK_GC_ENABLED: 'false', OAK_SHARDING_LOCAL_PREFIXES: '00-7f', OAK_SHARDING_REMOTE_ROUTES: '80-ff=http://127.0.0.1:8190',
      OAK_SHARDING_REMOTE_TOKEN: 'validator' };
    for (const file of ['fed-3x2-cluster-a.env', 'fed-3x2-cluster-b.env']) {
      const isolated = loadPack(file, cleanEnv(home, shell)).vars;
      assert.deepEqual([isolated.OAK_SHARDING_LOCAL_PREFIXES, isolated.OAK_SHARDING_REMOTE_ROUTES, isolated.OAK_SHARDING_REMOTE_TOKEN, isolated.OAK_GC_ENABLED,
        isolated.EXTRA_JAVA_OPTS], [null, null, null, null, ''], file);
    }

    const custom = loadPack('fed-3x2-cluster-b.env', cleanEnv(home, { FED_3X2_ROOT: path.join(home, 'elsewhere/fed') })).vars;
    assert.equal(custom.CLUSTER_RUNTIME_ROOT, path.join(home, 'elsewhere/fed/cluster-b'));
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test('fed-3x2 refuses federation roots at, under, above or symlinked into $HOME/oak-chain', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'oak-fed-pack-'));
  try {
    await mkdir(path.join(home, 'oak-chain'), { recursive: true });
    await symlink(path.join(home, 'oak-chain'), path.join(home, 'alias'));
    const refused = [
      path.join(home, 'oak-chain'),
      path.join(home, 'oak-chain/'),
      path.join(home, 'oak-chain/federation/3x2'),
      path.join(home, 'alias/fed'),
      home,
      path.dirname(home),
      'relative/fed',
      `${home}/with space`,
      `${home}/x/../oak-chain/y`,
    ];
    for (const root of refused) {
      for (const file of ['fed-3x2-cluster-a.env', 'fed-3x2-cluster-b.env']) {
        const result = loadPack(file, cleanEnv(home, { FED_3X2_ROOT: root }));
        assert.notEqual(result.status, 0, `${file} must refuse ${root}`);
        assert.match(result.stderr, /Refusing federation 3x2/, root);
      }
    }
    const extra = loadPack('fed-3x2-cluster-a.env', cleanEnv(home, { FED_3X2_ROOT: '/tmp/fed-x', OAK_PROTECTED_ROOTS: '/tmp' }));
    assert.notEqual(extra.status, 0, 'OAK_PROTECTED_ROOTS extends the protected set');
    const sibling = loadPack('fed-3x2-cluster-a.env', cleanEnv(home, { FED_3X2_ROOT: path.join(home, 'oak-chain-federation/3x2') }));
    assert.equal(sibling.status, 0, `a sibling of oak-chain is fine: ${sibling.stderr}`);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test('fed_3x2_load_cluster_env keeps every lifecycle path under the federation root', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'oak-fed-pack-'));
  try {
    const run = (extra) => spawnSync('bash', ['-c', 'source "$1/lib/fed-3x2.sh"; fed_3x2_load_cluster_env "$2" a && echo "$CLUSTER_RUNTIME_ROOT|$PID_DIR"', 'x', lifecycleDir, configDir], {
      encoding: 'utf8', env: cleanEnv(home, extra),
    });
    const ok = run({ PID_DIR: '/somewhere/else', CLUSTER_RUNTIME_ROOT: '/also/else' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stdout.trim(), `${home}/oak-chain-federation/3x2/cluster-a|${home}/oak-chain-federation/3x2/cluster-a/pids`, 'the pack wins over a stray environment');
    const refused = run({ FED_3X2_ROOT: path.join(home, 'oak-chain/x') });
    assert.notEqual(refused.status, 0);
    assert.equal(refused.stdout, '', 'nothing is printed (nor run) after a refusal');
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test('fed-3x2 clusters take their bucket/container only from their own overrides', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'oak-fed-pack-'));
  try {
    const shell = { OAK_BLOB_AWS_BUCKET: 'live-bucket', OAK_BLOB_AZURE_CONTAINER: 'live-container' };
    const bare = loadPack('fed-3x2-cluster-a.env', cleanEnv(home, shell)).vars;
    assert.equal(bare.OAK_BLOB_AWS_BUCKET, '', 'never falls back to the long-lived cluster\'s bucket');
    assert.equal(bare.OAK_BLOB_AZURE_CONTAINER, '');
    const overrides = {
      ...shell,
      FED_3X2_A_BLOB_AWS_BUCKET: 'fed-a', FED_3X2_A_BLOB_AZURE_CONTAINER: 'fed-a-c',
      FED_3X2_B_BLOB_AWS_BUCKET: 'fed-b', FED_3X2_B_BLOB_AZURE_CONTAINER: 'fed-b-c',
    };
    const a = loadPack('fed-3x2-cluster-a.env', cleanEnv(home, overrides)).vars;
    const b = loadPack('fed-3x2-cluster-b.env', cleanEnv(home, overrides)).vars;
    assert.deepEqual([a.OAK_BLOB_AWS_BUCKET, a.OAK_BLOB_AZURE_CONTAINER], ['fed-a', 'fed-a-c']);
    assert.deepEqual([b.OAK_BLOB_AWS_BUCKET, b.OAK_BLOB_AZURE_CONTAINER], ['fed-b', 'fed-b-c']);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});

test('fed_3x2_require_blob_stores names missing overrides and refuses a shared store', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'oak-fed-pack-'));
  try {
    const run = (extra) => spawnSync('bash', ['-c', 'source "$1/lib/fed-3x2.sh"; fed_3x2_require_blob_stores "$2"', 'x', lifecycleDir, configDir], {
      encoding: 'utf8', env: cleanEnv(home, extra),
    });
    const secret = 'c2VjcmV0LWtleQ==';
    const aws = { OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_SECRET_ACCESS_KEY: secret, OAK_BLOB_AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE' };

    const unset = run({});
    assert.equal(unset.status, 0, `each federation cluster uses <its root>/blobs: ${unset.stderr}`);

    const sharedDir = run({ OAK_BLOB_BACKEND: 'file', OAK_BLOB_FILE_PATH: '/tmp/fed-one-dir' });
    assert.equal(sharedDir.status, 1);
    assert.match(sharedDir.stderr, /federation cluster a and federation cluster b resolve to the same blob store \(directory \/tmp\/fed-one-dir\)/);

    const missing = run({ ...aws, FED_3X2_A_BLOB_AWS_BUCKET: 'fed-a' });
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing: FED_3X2_B_BLOB_AWS_BUCKET/);

    const same = run({ ...aws, FED_3X2_A_BLOB_AWS_BUCKET: 'fed-x', FED_3X2_B_BLOB_AWS_BUCKET: 'fed-x' });
    assert.equal(same.status, 1);
    assert.match(same.stderr, /federation cluster a and federation cluster b resolve to the same blob store \(bucket fed-x\)/);

    const live = run({ ...aws, OAK_BLOB_AWS_BUCKET: 'live', FED_3X2_A_BLOB_AWS_BUCKET: 'live', FED_3X2_B_BLOB_AWS_BUCKET: 'fed-b' });
    assert.equal(live.status, 1);
    assert.match(live.stderr, /federation cluster a and your shell's OAK_BLOB_\* store resolve to the same blob store/);

    const ok = run({ ...aws, OAK_BLOB_AWS_BUCKET: 'live', FED_3X2_A_BLOB_AWS_BUCKET: 'fed-a', FED_3X2_B_BLOB_AWS_BUCKET: 'fed-b' });
    assert.equal(ok.status, 0, ok.stderr);

    const azure = { OAK_BLOB_BACKEND: 'azure', OAK_BLOB_AZURE_CONNECTION_STRING: `AccountName=dev;AccountKey=${secret}` };
    const azureSame = run({ ...azure, FED_3X2_A_BLOB_AZURE_CONTAINER: 'c', FED_3X2_B_BLOB_AZURE_CONTAINER: 'c' });
    assert.equal(azureSame.status, 1);
    assert.match(azureSame.stderr, /resolve to the same blob store \(container c\)/);
    assert.equal(run({ ...azure, FED_3X2_A_BLOB_AZURE_CONTAINER: 'a', FED_3X2_B_BLOB_AZURE_CONTAINER: 'b' }).status, 0);

    for (const result of [unset, missing, same, live, ok, azureSame]) {
      assert.ok(!`${result.stdout}${result.stderr}`.includes(secret), 'no secret value is ever printed');
    }
  } finally {
    await rm(home, { force: true, recursive: true });
  }
});
