// Blob storage of the local validators (modes/mock/validators/lifecycle/lib/blob-storage.sh):
// the env contract, per-cluster stores, the launch record, the launchers and the binary read-back
// checks. Everything runs against temporary roots, stub launchers and a local stub HTTP server; no
// validator is started and no cloud store is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const validatorsDir = path.join(repoRoot, 'modes/mock/validators');
const lifecycleDir = path.join(validatorsDir, 'lifecycle');
const configDir = path.join(validatorsDir, 'config');
const blobLib = path.join(lifecycleDir, 'lib/blob-storage.sh');
const readbackLib = path.join(validatorsDir, 'tests/lib/_binary_readback_lib.sh');

const SECRET = 'c2VjcmV0LXZhbHVlLW5ldmVyLXByaW50ZWQ';
const AZURE_CONN = `DefaultEndpointsProtocol=https;AccountName=devacct;AccountKey=${SECRET};EndpointSuffix=core.windows.net`;

// A clean environment: no OAK_BLOB_* / AWS_* from the developer's shell leaks into a case.
function cleanEnv(extra = {}) {
  const env = { HOME: os.tmpdir(), PATH: process.env.PATH };
  return { ...env, ...extra };
}

function lib(script, env = {}) {
  return spawnSync('bash', ['-c', `source "$1"; ${script}`, 'test', blobLib], { encoding: 'utf8', env: cleanEnv(env) });
}

const noSecret = (result) => assert.ok(!`${result.stdout}${result.stderr}`.includes(SECRET), 'no secret value is ever printed');

test('oak_blob_require accepts the four profiles and names every missing variable', () => {
  const profiles = {
    'Shared directory': { OAK_BLOB_BACKEND: 'file', OAK_BLOB_FILE_PATH: '/tmp/oak/blobs' },
    'AWS S3, SDK chain': { OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'dev-bucket' },
    'AWS S3, explicit pair': { OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'dev', OAK_BLOB_AWS_ACCESS_KEY_ID: 'AKID', OAK_BLOB_AWS_SECRET_ACCESS_KEY: SECRET },
    'Cloudflare R2': {
      OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'dev', OAK_BLOB_AWS_REGION: 'auto', OAK_BLOB_AWS_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
      OAK_BLOB_AWS_ACCESS_KEY_ID: 'r2id', OAK_BLOB_AWS_SECRET_ACCESS_KEY: SECRET,
    },
    'Azure Blob': { OAK_BLOB_BACKEND: 'azure', OAK_BLOB_AZURE_CONNECTION_STRING: AZURE_CONN, OAK_BLOB_AZURE_CONTAINER: 'dev' },
  };
  for (const [name, env] of Object.entries(profiles)) {
    const result = lib('oak_blob_require && oak_blob_describe && oak_blob_record_pairs', env);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    noSecret(result);
  }
  const r2 = lib('oak_blob_describe; oak_blob_record_pairs', profiles['Cloudflare R2']);
  assert.match(r2.stdout, /^aws bucket=dev region=auto endpoint=https:\/\/acct\.r2\.cloudflarestorage\.com credentials=OAK_BLOB_AWS_ACCESS_KEY_ID\/OAK_BLOB_AWS_SECRET_ACCESS_KEY$/m);
  assert.deepEqual(r2.stdout.trim().split('\n').slice(1), [
    'OAK_BLOB_BACKEND=aws', 'OAK_BLOB_AWS_BUCKET=dev', 'OAK_BLOB_AWS_REGION=auto', 'OAK_BLOB_AWS_ENDPOINT=https://acct.r2.cloudflarestorage.com',
  ]);
  const s3 = lib('oak_blob_record_pairs; oak_blob_describe', profiles['AWS S3, SDK chain']);
  assert.match(s3.stdout, /OAK_BLOB_AWS_REGION=us-east-1\n/, 'the region is recorded as the runtime resolves it');
  assert.match(s3.stdout, /credentials=AWS SDK default chain/);
  assert.deepEqual(lib('oak_blob_record_pairs', profiles['Azure Blob']).stdout.trim().split('\n'), ['OAK_BLOB_BACKEND=azure', 'OAK_BLOB_AZURE_CONTAINER=dev']);
  const dir = lib('oak_blob_describe; oak_blob_record_pairs', profiles['Shared directory']);
  assert.deepEqual(dir.stdout.trim().split('\n'), ['file path=/tmp/oak/blobs (shared by the validators on this host)', 'OAK_BLOB_BACKEND=file', 'OAK_BLOB_FILE_PATH=/tmp/oak/blobs']);

  const failures = [
    [{}, /Missing: OAK_BLOB_BACKEND$/m],
    [{ OAK_BLOB_BACKEND: 'ipfs' }, /OAK_BLOB_BACKEND must be file, aws or azure, not 'ipfs'/],
    [{ OAK_BLOB_BACKEND: 'file' }, /Missing: OAK_BLOB_FILE_PATH$/m],
    [{ OAK_BLOB_BACKEND: 'file', OAK_BLOB_FILE_PATH: 'oak/blobs' }, /OAK_BLOB_FILE_PATH must be an absolute path/],
    [{ OAK_BLOB_BACKEND: 'aws' }, /Missing: OAK_BLOB_AWS_BUCKET$/m],
    [{ OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'b', OAK_BLOB_AWS_ACCESS_KEY_ID: 'AKID' }, /Missing: OAK_BLOB_AWS_SECRET_ACCESS_KEY$/m],
    [{ OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'b', OAK_BLOB_AWS_SECRET_ACCESS_KEY: SECRET }, /Missing: OAK_BLOB_AWS_ACCESS_KEY_ID$/m],
    [{ OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'b', OAK_BLOB_AWS_ENDPOINT: 'acct.r2.cloudflarestorage.com' }, /OAK_BLOB_AWS_ENDPOINT must be an http\(s\) URL/],
    [{ OAK_BLOB_BACKEND: 'azure' }, /Missing: OAK_BLOB_AZURE_CONNECTION_STRING OAK_BLOB_AZURE_CONTAINER$/m],
    [{ OAK_BLOB_BACKEND: 'azure', OAK_BLOB_AZURE_CONNECTION_STRING: AZURE_CONN }, /Missing: OAK_BLOB_AZURE_CONTAINER$/m],
  ];
  for (const [env, pattern] of failures) {
    const result = lib('oak_blob_require', env);
    assert.equal(result.status, 1, JSON.stringify(env));
    assert.match(result.stderr, pattern);
    noSecret(result);
  }
});

test('oak_blob_default_local gives an unconfigured cluster the file store under its root and leaves a cloud store alone', () => {
  const store = (env, root = '/tmp/oak-root/') => lib(`oak_blob_default_local "${root}"; printf '%s|%s|%s' "$OAK_BLOB_BACKEND" "\${OAK_BLOB_FILE_PATH:-}" "$(oak_blob_identity)"`, env).stdout;
  assert.equal(store({}), 'file|/tmp/oak-root/blobs|file|/tmp/oak-root/blobs');
  assert.equal(store({ OAK_BLOB_BACKEND: 'file' }), 'file|/tmp/oak-root/blobs|file|/tmp/oak-root/blobs');
  assert.equal(store({ OAK_BLOB_FILE_PATH: '/srv/blobs' }), 'file|/srv/blobs|file|/srv/blobs', 'an explicit directory is kept');
  assert.equal(store({ OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'dev' }), 'aws||aws|s3|dev', 'a cloud store is not touched');
  assert.notEqual(store({}, '/tmp/a'), store({}, '/tmp/b'), 'two roots are two stores');
});

test('oak_blob_refuse_secret_java_opts refuses secrets on the command line and names only the option', () => {
  for (const opt of [`-Doak.blob.aws.secretAccessKey=${SECRET}`, `-Doak.blob.azure.connectionString=${SECRET}`, `-Daws.secret.access.key=${SECRET}`, `-Dsome.password=${SECRET}`]) {
    const result = lib('oak_blob_refuse_secret_java_opts "$OPTS"', { OPTS: `-Dfoo=1 ${opt}` });
    assert.equal(result.status, 1, opt);
    assert.match(result.stderr, new RegExp(`Refusing JVM option ${opt.split('=')[0].replace(/\./g, '\\.')}=…`));
    noSecret(result);
  }
  const fine = lib('oak_blob_refuse_secret_java_opts "$OPTS"', { OPTS: '-Doak.sharding.enabled=true -Doak.gc.binary.interval.ms=60000 -Doak.blob.aws.bucket=x' });
  assert.equal(fine.status, 0, fine.stderr);
});

test('oak_blob_identity and oak_blob_require_distinct tell stores apart by endpoint, bucket, account and container', () => {
  const identity = (env) => lib('oak_blob_identity', env).stdout.trim();
  const s3 = identity({ OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'dev' });
  const r2 = identity({ OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'dev', OAK_BLOB_AWS_ENDPOINT: 'https://ACCT.r2.cloudflarestorage.com/' });
  assert.notEqual(s3, r2, 'the same bucket name on S3 and on R2 are different stores');
  assert.equal(r2, identity({ OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'dev', OAK_BLOB_AWS_ENDPOINT: 'https://acct.r2.cloudflarestorage.com' }));
  const azure = (conn, container) => identity({ OAK_BLOB_BACKEND: 'azure', OAK_BLOB_AZURE_CONNECTION_STRING: conn, OAK_BLOB_AZURE_CONTAINER: container });
  assert.notEqual(azure(AZURE_CONN, 'c'), azure(AZURE_CONN.replace('devacct', 'other'), 'c'), 'same container, other account');
  assert.ok(!azure(AZURE_CONN, 'c').includes(SECRET), 'the identity holds the account name, not the key');

  const distinct = spawnSync('bash', ['-c', 'source "$1"; oak_blob_require_distinct A id1 "bucket a" B id2 "bucket b" C id3 "bucket c"', 't', blobLib], { encoding: 'utf8' });
  assert.equal(distinct.status, 0, distinct.stderr);
  const same = spawnSync('bash', ['-c', 'source "$1"; oak_blob_require_distinct A id1 "bucket a" B id2 "bucket b" C id1 "bucket a"', 't', blobLib], { encoding: 'utf8' });
  assert.equal(same.status, 1);
  assert.match(same.stderr, /A and C resolve to the same blob store \(bucket a\)/);
});

test('sharded cluster packs map CLUSTER_<X>_BLOB_* onto the cluster and fall back to the shell', () => {
  const load = (file, env) => spawnSync('bash', ['-c', 'set -euo pipefail; set -a; source "$1/mock.env"; source "$1/$2"; set +a; printf "%s|%s" "$OAK_BLOB_AWS_BUCKET" "$OAK_BLOB_AZURE_CONTAINER"', 'p', configDir, file], {
    encoding: 'utf8', env: cleanEnv(env),
  });
  const shell = { OAK_BLOB_AWS_BUCKET: 'shell-bucket', OAK_BLOB_AZURE_CONTAINER: 'shell-container' };
  for (const [file, label] of [['3x2-cluster-a.env', 'A'], ['3x3-cluster-b.env', 'B'], ['5x3x3-cluster-c.env', 'C'], ['5x3-cluster-b.env', 'B']]) {
    assert.equal(load(file, shell).stdout, 'shell-bucket|shell-container', `${file} falls back`);
    const own = load(file, { ...shell, [`CLUSTER_${label}_BLOB_AWS_BUCKET`]: `own-${label}`, [`CLUSTER_${label}_BLOB_AZURE_CONTAINER`]: `own-c-${label}` });
    assert.equal(own.stdout, `own-${label}|own-c-${label}`, `${file} takes its own override`);
  }
  assert.equal(load('single-cluster-3.env', shell).stdout, 'shell-bucket|shell-container');
});

// A copy of lifecycle/ and config/ whose start-cluster.sh only reports the store it was handed.
async function stubbedTree() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-blob-tree-'));
  await cp(lifecycleDir, path.join(dir, 'lifecycle'), { recursive: true });
  await cp(configDir, path.join(dir, 'config'), { recursive: true });
  await writeFile(path.join(dir, 'lifecycle/start-cluster.sh'),
    '#!/bin/bash\necho "would start $OAK_CLUSTER_NAME on ${OAK_BLOB_BACKEND:-?}:${OAK_BLOB_AWS_BUCKET:-}${OAK_BLOB_AZURE_CONTAINER:-}"\n');
  await chmod(path.join(dir, 'lifecycle/start-cluster.sh'), 0o755);
  return dir;
}

test('start-3x2/start-3x3 give each cluster its own store and refuse shared ones before any cluster starts', async () => {
  const dir = await stubbedTree();
  try {
    const run = (script, env) => spawnSync('bash', [path.join(dir, 'lifecycle', script)], { encoding: 'utf8', env: cleanEnv({ HOME: dir, ...env }) });
    const unset = run('start-3x3.sh', {});
    assert.equal(unset.status, 0, 'unconfigured clusters each use <their root>/blobs');
    assert.equal(unset.stdout.split('\n').filter((line) => line.startsWith('would start')).length, 3);

    const sharedDir = run('start-3x2.sh', { OAK_BLOB_FILE_PATH: '/tmp/one-dir' });
    assert.equal(sharedDir.status, 1);
    assert.match(sharedDir.stderr, /cluster-a and cluster-b resolve to the same blob store \(directory \/tmp\/one-dir\)/);
    assert.match(sharedDir.stderr, /unset OAK_BLOB_FILE_PATH/);
    assert.doesNotMatch(sharedDir.stdout, /would start/);

    const aws = { OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'dev', OAK_BLOB_AWS_ACCESS_KEY_ID: 'AKID', OAK_BLOB_AWS_SECRET_ACCESS_KEY: SECRET };
    const shared = run('start-3x2.sh', aws);
    assert.equal(shared.status, 1);
    assert.match(shared.stderr, /cluster-a and cluster-b resolve to the same blob store \(bucket dev\)/);
    assert.doesNotMatch(shared.stdout, /would start/);
    noSecret(shared);

    const twoOfThree = run('start-3x3.sh', { ...aws, CLUSTER_B_BLOB_AWS_BUCKET: 'dev-b' });
    assert.equal(twoOfThree.status, 1);
    assert.match(twoOfThree.stderr, /cluster-a and cluster-c resolve to the same blob store/);

    const ok = run('start-3x3.sh', { ...aws, CLUSTER_B_BLOB_AWS_BUCKET: 'dev-b', CLUSTER_C_BLOB_AWS_BUCKET: 'dev-c' });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.deepEqual(ok.stdout.split('\n').filter((line) => line.startsWith('would start')),
      ['would start cluster-a on aws:dev', 'would start cluster-b on aws:dev-b', 'would start cluster-c on aws:dev-c']);
    noSecret(ok);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('start-cluster.sh defaults to <root>/blobs and fails fast on a bad store before touching anything', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oak-blob-start-'));
  try {
    // Belt and braces: a jar that does not exist stops the script right after the blob check.
    const env = cleanEnv({ HOME: root, CLUSTER_RUNTIME_ROOT: root, OAK_CONSENSUS_JAR: path.join(root, 'missing.jar'), OAK_VALIDATOR_HTTP_BASE_PORT: '1' });
    const unset = spawnSync('bash', [path.join(lifecycleDir, 'start-cluster.sh'), '--no-caffeinate'], { encoding: 'utf8', env });
    assert.equal(unset.status, 1);
    assert.ok(unset.stdout.includes(`Blob storage: file path=${root}/blobs`), unset.stdout);
    assert.match(unset.stdout, /missing\.jar/, 'past the blob check, stopped by the jar check');

    const relative = spawnSync('bash', [path.join(lifecycleDir, 'start-cluster.sh'), '--no-caffeinate'], { encoding: 'utf8', env: { ...env, OAK_BLOB_FILE_PATH: 'blobs' } });
    assert.equal(relative.status, 1);
    assert.match(relative.stderr, /OAK_BLOB_FILE_PATH must be an absolute path/);
    assert.doesNotMatch(relative.stdout, /missing\.jar/, 'refused before the jar check');

    const secretOpt = spawnSync('bash', [path.join(lifecycleDir, 'start-cluster.sh')], {
      encoding: 'utf8', env: { ...env, OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'b', EXTRA_JAVA_OPTS: `-Doak.blob.aws.secretAccessKey=${SECRET}` },
    });
    assert.equal(secretOpt.status, 1);
    assert.match(secretOpt.stderr, /Refusing JVM option -Doak\.blob\.aws\.secretAccessKey=…/);
    noSecret(secretOpt);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('start-cluster.sh records the store by name only and refuses to relaunch a root on another store', { timeout: 60_000 }, async () => {
  // A copy of the validators tree whose launcher only notes what it was given.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-blob-launch-'));
  try {
    const tree = path.join(dir, 'modes/mock/validators');
    await mkdir(tree, { recursive: true });
    for (const sub of ['lifecycle', 'debug', 'monitoring']) await cp(path.join(validatorsDir, sub), path.join(tree, sub), { recursive: true });
    // start-cluster.sh checks EXTRA_JAVA_OPTS with the repo's validator config writer (../../../../src from lifecycle/).
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await cp(path.join(repoRoot, 'src/validator-config.mjs'), path.join(dir, 'src/validator-config.mjs'));
    const marker = path.join(dir, 'launched.txt');
    await writeFile(path.join(tree, 'debug/run-validator-node.sh'),
      `#!/bin/bash\necho "node=$1 path=\${OAK_BLOB_FILE_PATH:-} bucket=\${OAK_BLOB_AWS_BUCKET:-} secret=\${OAK_BLOB_AWS_SECRET_ACCESS_KEY:+set}" >> "${marker}"\n`);
    await chmod(path.join(tree, 'debug/run-validator-node.sh'), 0o755);
    const newRoot = async (name) => {
      const root = path.join(dir, name);
      await mkdir(path.join(root, 'pids'), { recursive: true });
      await writeFile(path.join(root, 'cluster-keystore.properties'), 'walletAddress=0x00000000000000000000000000000000000000aa\n');
      return root;
    };
    const launchedLines = async () => {
      const deadline = Date.now() + 10_000;
      let launched = '';
      while (Date.now() < deadline && launched.trim().split('\n').length < 3) {
        launched = await readFile(marker, 'utf8').catch(() => '');
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return launched.trim().split('\n').sort();
    };
    const root = await newRoot('root');
    const record = path.join(root, 'pids/cluster-launch.env');
    await writeFile(record, '# old\nOAK_CLUSTER_SIZE=3\nOAK_BLOB_BACKEND=aws\nOAK_BLOB_AWS_BUCKET=recorded\nOAK_BLOB_AWS_REGION=us-east-1\nOAK_BLOB_AWS_ENDPOINT=\n');
    const port = await freePort();
    const jar = path.join(dir, 'oak-segment-consensus.jar');
    await writeFile(jar, 'jar bytes org/apache/jackrabbit/oak/segment/consensus/config/ValidatorConfiguration.class');
    const env = cleanEnv({
      CLUSTER_RUNTIME_ROOT: root, HOME: dir, OAK_VALIDATOR_HTTP_BASE_PORT: String(port), AERON_CLUSTER_BASE_PORT: '47000',
      OAK_CONSENSUS_JAR: jar, OPS_EDGE_WORKER_DIR: path.join(dir, 'no-edge-worker'), OPS_PROXY_PORT: String(port + 50),
      OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_ACCESS_KEY_ID: 'AKID', OAK_BLOB_AWS_SECRET_ACCESS_KEY: SECRET,
    });
    const start = (extra) => runAsync([path.join(tree, 'lifecycle/start-cluster.sh'), '--no-caffeinate', '--no-watchdog', '--no-load-observer', '--wait-seconds', '0'], { ...env, ...extra });

    let result = await start({ OAK_BLOB_AWS_BUCKET: 'other' });
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /This cluster was launched with OAK_BLOB_AWS_BUCKET=recorded; this start would use OAK_BLOB_AWS_BUCKET=other/);
    await assert.rejects(readFile(marker), 'no validator was launched');

    result = await start({ OAK_BLOB_BACKEND: '' });
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /launched with OAK_BLOB_BACKEND=aws; this start would use OAK_BLOB_BACKEND=file/, 'the default does not move a bucket cluster');
    await assert.rejects(readFile(marker), 'no validator was launched');

    result = await start({ OAK_BLOB_AWS_BUCKET: 'recorded' });
    assert.equal(result.code, 0, result.output);
    assert.ok(!result.output.includes(SECRET), 'no secret in the output');
    const text = await readFile(record, 'utf8');
    for (const line of ['OAK_BLOB_BACKEND=aws', 'OAK_BLOB_AWS_BUCKET=recorded', 'OAK_BLOB_AWS_REGION=us-east-1', 'OAK_BLOB_AWS_ENDPOINT=']) {
      assert.ok(text.split('\n').includes(line), `${line} in ${text}`);
    }
    assert.ok(!text.includes(SECRET) && !text.includes('ACCESS_KEY'), 'credentials are never recorded');
    assert.deepEqual(await launchedLines(), [0, 1, 2].map((n) => `node=${n} path= bucket=recorded secret=set`), 'members inherit the store and its credentials');

    await rm(marker);
    const fileRoot = await newRoot('file-root');
    result = await start({ CLUSTER_RUNTIME_ROOT: fileRoot, OAK_BLOB_BACKEND: '', OAK_BLOB_AWS_ACCESS_KEY_ID: '', OAK_BLOB_AWS_SECRET_ACCESS_KEY: '' });
    assert.equal(result.code, 0, result.output);
    const fileRecord = (await readFile(path.join(fileRoot, 'pids/cluster-launch.env'), 'utf8')).split('\n');
    for (const line of ['OAK_BLOB_BACKEND=file', `OAK_BLOB_FILE_PATH=${fileRoot}/blobs`]) assert.ok(fileRecord.includes(line), `${line} in the record`);
    assert.deepEqual(await launchedLines(), [0, 1, 2].map((n) => `node=${n} path=${fileRoot}/blobs bucket= secret=`), 'every member shares <root>/blobs');
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// A stand-in `java` that records its arguments and which blob variables it inherited (names only).
async function stubJava(dir) {
  const bin = path.join(dir, 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, 'java'), [
    '#!/bin/bash',
    'printf "%s\\n" "$@" > "$STUB_ARGS_FILE"',
    'env | sed -n "s/^\\(OAK_BLOB_[A-Z_]*\\)=.*/\\1/p" | sort > "$STUB_ARGS_FILE.env"',
    '',
  ].join('\n'));
  await chmod(path.join(bin, 'java'), 0o755);
  return bin;
}

for (const mode of ['mock', 'sepolia']) {
  test(`${mode} run-validator-node.sh refuses a missing blob store and passes the rest through the environment only`, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-blob-launcher-'));
    try {
      const bin = await stubJava(dir);
      await mkdir(path.join(dir, 'workspace/jackrabbit-oak'), { recursive: true });
      const jar = path.join(dir, 'oak-segment-consensus.jar');
      await writeFile(jar, 'jar org/apache/jackrabbit/oak/segment/consensus/config/ValidatorConfiguration.class');
      const argsFile = path.join(dir, 'java-args.txt');
      const launcher = path.join(repoRoot, `modes/${mode}/validators/debug/run-validator-node.sh`);
      const run = (extra) => spawnSync('bash', [launcher, '0'], {
        encoding: 'utf8',
        env: cleanEnv({
          CLUSTER_RUNTIME_ROOT: path.join(dir, 'root'), HOME: dir, MODE_CONFIG_FILE: path.join(dir, 'none.env'),
          OAK_BLOCKCHAIN_CONTRACT_ADDRESS: '0x0000000000000000000000000000000000000001', OAK_BLOCKCHAIN_RPC_URL: 'http://127.0.0.1:1',
          OAK_CONSENSUS_JAR: jar, OAK_ROOT: path.join(dir, 'workspace'), PATH: `${bin}:${process.env.PATH}`, STUB_ARGS_FILE: argsFile, ...extra,
        }),
        timeout: 20_000,
      });

      const missing = run({ OAK_BLOB_BACKEND: 'azure', OAK_BLOB_AZURE_CONNECTION_STRING: AZURE_CONN });
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /Missing: OAK_BLOB_AZURE_CONTAINER/);
      await assert.rejects(readFile(argsFile), 'java never runs');
      noSecret(missing);

      const ok = run({ OAK_BLOB_BACKEND: 'aws', OAK_BLOB_AWS_BUCKET: 'dev', OAK_BLOB_AWS_ACCESS_KEY_ID: 'AKID', OAK_BLOB_AWS_SECRET_ACCESS_KEY: SECRET });
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);
      assert.match(ok.stdout, /Blob Storage: aws bucket=dev region=us-east-1 endpoint=AWS S3 credentials=OAK_BLOB_AWS_ACCESS_KEY_ID\/OAK_BLOB_AWS_SECRET_ACCESS_KEY/);
      noSecret(ok);
      const args = await readFile(argsFile, 'utf8');
      assert.ok(!args.includes(SECRET), 'no secret on the java command line');
      assert.doesNotMatch(args, /-Dblobstore\.|-Dipfs\.|-Doak\.blob\./, 'no blob setting is passed as a -D option');
      assert.deepEqual((await readFile(`${argsFile}.env`, 'utf8')).trim().split('\n'),
        ['OAK_BLOB_AWS_ACCESS_KEY_ID', 'OAK_BLOB_AWS_BUCKET', 'OAK_BLOB_AWS_SECRET_ACCESS_KEY', 'OAK_BLOB_BACKEND'], 'java inherits them');
      // The store goes into the validator's config by name; credentials only as references it resolves from that environment.
      const configDir = mode === 'mock' ? path.join(dir, 'root/validator-0/config') : path.join(dir, 'oak-chain/validator-0/config');
      const cfg = async (pid) => JSON.parse(await readFile(path.join(configDir, `org.apache.jackrabbit.oak.segment.${pid}.cfg.json`), 'utf8'));
      assert.deepEqual(await cfg('consensus.config.StorageBackendTuningConfig'), {
        'blob.aws.access.key.id': '$[env:OAK_BLOB_AWS_ACCESS_KEY_ID;default=]', 'blob.aws.bucket': 'dev', 'blob.aws.secret.access.key': '$[env:OAK_BLOB_AWS_SECRET_ACCESS_KEY;default=]',
        'blob.backend': 'aws',
      });
      for (const name of await readdir(configDir)) {
        assert.ok(!(await readFile(path.join(configDir, name), 'utf8')).includes(SECRET), `no secret in ${name}`);
      }
      if (mode === 'sepolia') {
        assert.deepEqual(await cfg('consensus.config.BlockchainConfigTuningConfig'), {
          'contract.address': '0x0000000000000000000000000000000000000001', mode: 'sepolia', 'rpc.url': '$[env:OAK_BLOCKCHAIN_RPC_URL]',
        }, 'the RPC URL (it may carry an API key) only as a reference');
      }
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function runAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn('bash', args, { cwd: repoRoot, env });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (code) => resolve({ code, output }));
  });
}

async function reported(port) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      return await (await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) })).json();
    } catch (_error) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('stub validator never answered');
}

test('member.sh restarts a member on the recorded blob store and refuses another one', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oak-blob-member-'));
  await mkdir(path.join(root, 'pids'), { recursive: true });
  const port = await freePort();
  const stub = path.join(root, 'stub-validator.sh');
  await writeFile(stub, [
    '#!/bin/bash',
    'port=$((OAK_VALIDATOR_HTTP_BASE_PORT + $1 * OAK_VALIDATOR_HTTP_PORT_STEP))',
    'exec node -e "require(\'http\').createServer((q,s)=>{s.end(JSON.stringify({backend:process.env.OAK_BLOB_BACKEND??null,path:process.env.OAK_BLOB_FILE_PATH??null,bucket:process.env.OAK_BLOB_AWS_BUCKET??null,region:process.env.OAK_BLOB_AWS_REGION??null,secret:Boolean(process.env.OAK_BLOB_AWS_SECRET_ACCESS_KEY)}))}).listen(Number(process.argv[1]),\'127.0.0.1\')" "$port" --store "$CLUSTER_RUNTIME_ROOT/validator-$1"',
    '',
  ].join('\n'));
  await chmod(stub, 0o755);
  const env = cleanEnv({ CLUSTER_RUNTIME_ROOT: root, HOME: root, STOP_WAIT_SECONDS: '5', VALIDATOR_SCRIPT: stub, OAK_BLOB_AWS_SECRET_ACCESS_KEY: SECRET, OAK_BLOB_AWS_ACCESS_KEY_ID: 'AKID' });
  const member = path.join(lifecycleDir, 'member.sh');
  const writeRecord = (blobLines) => writeFile(path.join(root, 'pids/cluster-launch.env'), [
    '# test', 'OAK_CLUSTER_SIZE=3', `OAK_VALIDATOR_HTTP_BASE_PORT=${port}`, 'OAK_VALIDATOR_HTTP_PORT_STEP=2', ...blobLines,
    'OAK_VALIDATOR_AUTH=file', `OAK_VALIDATOR_AUTH_TOKEN_FILE=${path.join(root, 'auth-token')}`, '',
  ].join('\n'));
  await writeFile(path.join(root, 'auth-token'), 'member-token\n', { mode: 0o600 });
  await writeRecord(['OAK_BLOB_BACKEND=aws', 'OAK_BLOB_AWS_BUCKET=recorded-bucket', 'OAK_BLOB_AWS_REGION=us-east-1', 'OAK_BLOB_AWS_ENDPOINT=']);
  try {
    let result = await runAsync([member, 'start', '0'], env);
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(await reported(port), { backend: 'aws', path: null, bucket: 'recorded-bucket', region: 'us-east-1', secret: true });
    result = await runAsync([member, 'stop', '0'], env);
    assert.equal(result.code, 0, result.output);

    result = await runAsync([member, 'start', '0'], { ...env, OAK_BLOB_AWS_BUCKET: 'other-bucket' });
    assert.equal(result.code, 1);
    assert.match(result.output, /OAK_BLOB_AWS_BUCKET=other-bucket in your environment, but this cluster was launched with OAK_BLOB_AWS_BUCKET=recorded-bucket/);
    result = await runAsync([member, 'start', '0'], { ...env, OAK_BLOB_AWS_ENDPOINT: 'https://acct.r2.cloudflarestorage.com' });
    assert.equal(result.code, 1, 'an R2 endpoint is another store than the recorded S3 bucket');
    assert.match(result.output, /launched with OAK_BLOB_AWS_ENDPOINT=<unset>/);
    assert.ok(!result.output.includes(SECRET));

    await writeRecord(['OAK_BLOB_BACKEND=file', 'OAK_BLOB_FILE_PATH=/srv/cluster/blobs']);
    result = await runAsync([member, 'start', '0'], env);
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(await reported(port), { backend: 'file', path: '/srv/cluster/blobs', bucket: null, region: null, secret: true });
    result = await runAsync([member, 'stop', '0'], env);
    assert.equal(result.code, 0, result.output);
    result = await runAsync([member, 'start', '0'], { ...env, OAK_BLOB_FILE_PATH: '/srv/other' });
    assert.equal(result.code, 1, 'another directory is another store');
    assert.match(result.output, /OAK_BLOB_FILE_PATH=\/srv\/other in your environment, but this cluster was launched with OAK_BLOB_FILE_PATH=\/srv\/cluster\/blobs/);
  } finally {
    try {
      const pid = Number((await readFile(path.join(root, 'pids/validator-0.pid'), 'utf8')).trim());
      if (pid > 0) process.kill(pid, 'SIGKILL');
    } catch (_error) {
      // Already stopped.
    }
    await rm(root, { force: true, recursive: true });
  }
});

// A stand-in validator for the read-back checks: one committed binary record and its blob. The record
// keeps its bytes in file/jcr:content (genesis 2.4.0); `legacy` serves the pre-2.4.0 record instead.
const RECORD_PATH = '/oak:content/x/content/file/file-1-0123abcd';
async function blobValidator({ signing, corrupt = false, legacy = false, storeType = 'aws' } = {}) {
  const bytes = Buffer.from('binary payload for the read-back check '.repeat(600));
  const sha = createHash('sha256').update(bytes).digest('hex');
  const blobId = `${sha}#${bytes.length}`;
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    seen.push(`${req.method} ${url.pathname}`);
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/health') return json(200, { blobStoreActive: true, blobStoreType: storeType });
    if (url.pathname === '/api/explore') {
      const data = `[Binary: ${bytes.length} bytes, id=${blobId}]`;
      const record = { contentType: 'file', 'oak:message': 'm' };
      if (legacy) return json(200, { children: [], properties: { ...record, 'jcr:blobId': blobId, 'jcr:data': data } });
      if (url.searchParams.get('path') === RECORD_PATH) return json(200, { children: ['file'], properties: record });
      if (url.searchParams.get('path') === `${RECORD_PATH}/file/jcr:content`) return json(200, { children: [], properties: { 'jcr:data': data, 'jcr:mimeType': 'application/octet-stream' } });
      return json(404, { error: 'Node not found' });
    }
    if (url.pathname.startsWith('/v1/binary/download-url/')) {
      if (!signing) return json(503, { error: 'blob_url_signing_not_configured', message: 'Set the signing keys to issue signed blob URLs' });
      const id = decodeURIComponent(url.pathname.slice('/v1/binary/download-url/'.length));
      return json(200, { blobId: id, expiresAt: 1, keyId: 'k1', url: `/api/blob/${encodeURIComponent(id)}?exp=1&kid=k1&sig=abc` });
    }
    if (url.pathname.startsWith('/api/blob/')) {
      res.writeHead(200);
      return res.end(corrupt ? Buffer.concat([bytes, Buffer.from('x')]) : bytes);
    }
    return json(404, { error: 'not found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { blobId, bytes, close: () => new Promise((resolve) => server.close(resolve)), seen, url: `http://127.0.0.1:${server.address().port}` };
}

test('the binary read-back checks use the signed download URL and compare sha256', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-blob-readback-'));
  const file = path.join(dir, 'upload.bin');
  // Async: the stub validator answers from this process's event loop.
  const check = (validator, extra = {}) => new Promise((resolve) => {
    const child = spawn('bash', ['-c', [
      'set -e; source "$1"',
      'binary_check_blob_store "$(curl -s --max-time 5 "$2/health")"',
      `binary_check_oak_node "$2" ${RECORD_PATH}`,
      'binary_read_back "$2" "$BINARY_BLOB_ID" "$3"',
    ].join('; '), 't', readbackLib, validator.url, file], { env: cleanEnv(extra) });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stderr, stdout }));
  });
  let validator = await blobValidator({ signing: true });
  try {
    await writeFile(file, validator.bytes);
    let result = await check(validator);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Blob store active \(aws\)/);
    assert.match(result.stdout, /file\/jcr:content\/jcr:data stored as Oak binary/);
    assert.match(result.stdout, /jcr:mimeType: application\/octet-stream/);
    assert.match(result.stdout, /Signed download URL issued/);
    assert.match(result.stdout, /Read-back bytes match the upload/);
    assert.ok(validator.seen.includes(`GET /v1/binary/download-url/${validator.blobId.split('#')[0]}%23${validator.bytes.length}`), validator.seen.join('\n'));
    await validator.close();

    validator = await blobValidator({ signing: false, storeType: 'file' });
    result = await check(validator);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Blob store active \(file\)/);
    assert.match(result.stdout, /issues no signed URLs: Set the signing keys/);
    result = await check(validator, { REQUIRE_SIGNED_URL: 'true' });
    assert.equal(result.status, 1, 'REQUIRE_SIGNED_URL=true makes the missing signature a failure');
    assert.match(result.stdout, /download-url answered HTTP 503/);
    await validator.close();

    validator = await blobValidator({ corrupt: true, signing: true });
    result = await check(validator);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Binary read-back: sha256 differs from the uploaded file/);
    await validator.close();

    validator = await blobValidator({ legacy: true, signing: true });
    result = await check(validator);
    assert.equal(result.status, 1, 'a record that holds its own jcr:data is the pre-2.4.0 layout');
    assert.match(result.stdout, /Record has no file child/);
  } finally {
    await validator.close().catch(() => {});
    await rm(dir, { force: true, recursive: true });
  }
});
