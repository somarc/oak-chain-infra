// The validator API token (modes/mock/validators/lifecycle/lib/validator-auth.sh, src/validator-auth.mjs): the per-user
// 0600 token file, the environment override, oak_vcurl, the launch record, member restarts and the Node clients.
// Temporary HOMEs, stub launchers and a local stub HTTP server; no validator is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHttp } from '../src/harness/http.mjs';
import { validatorAuthToken, validatorAuthTokenFile } from '../src/validator-auth.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const validatorsDir = path.join(repoRoot, 'modes/mock/validators');
const lifecycleDir = path.join(validatorsDir, 'lifecycle');
const authLib = path.join(lifecycleDir, 'lib/validator-auth.sh');
const ENV_TOKEN = 'env-token-"quoted"\\back';

function shell(script, env) {
  return spawnSync('bash', ['-c', `source "$1"; ${script}`, 'test', authLib], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
}

// For scripts that call the in-process stub server: spawnSync would block the event loop that answers them.
function shellAsync(script, env) {
  return new Promise((resolve) => {
    const child = spawn('bash', ['-c', `source "$1"; ${script}`, 'test', authLib], { env: { PATH: process.env.PATH, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (status) => resolve({ status, stderr, stdout }));
  });
}

async function withDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-auth-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

const tokenFileOf = (home) => path.join(home, '.config/oak-chain/validator-auth-token');
const modeOf = async (file) => (await stat(file)).mode & 0o777;

async function headerServer() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization ?? null);
    res.setHeader('content-type', 'application/json');
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { close: () => new Promise((resolve) => server.close(resolve)), seen, url: `http://127.0.0.1:${server.address().port}/v1/consensus/leader` };
}

test('oak_auth_ensure creates one 0600 token per user, reuses it and never prints it', async () => withDir(async (home) => {
  const first = shell('oak_auth_ensure && oak_auth_describe && oak_auth_record_pairs', { HOME: home });
  assert.equal(first.status, 0, first.stderr);
  const file = tokenFileOf(home);
  const token = (await readFile(file, 'utf8')).trim();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(await modeOf(file), 0o600);
  const curlrc = path.join(home, '.config/oak-chain/validator-auth.curlrc');
  assert.equal(await modeOf(curlrc), 0o600);
  assert.equal(await readFile(curlrc, 'utf8'), `header = "Authorization: ${token}"\n`);
  assert.deepEqual(first.stdout.trim().split('\n'), [file, 'OAK_VALIDATOR_AUTH=file', `OAK_VALIDATOR_AUTH_TOKEN_FILE=${file}`]);
  const second = shell('oak_auth_ensure', { HOME: home });
  assert.equal(second.status, 0, second.stderr);
  assert.equal((await readFile(file, 'utf8')).trim(), token, 'the second launch reuses the token');
  for (const result of [first, second]) assert.ok(!`${result.stdout}${result.stderr}`.includes(token), 'the token is never printed');
}));

test('an exported OAK_VALIDATOR_AUTH_TOKEN wins and creates no token file', async () => withDir(async (home) => {
  const result = shell('oak_auth_ensure && oak_auth_describe && oak_auth_record_pairs', { HOME: home, OAK_VALIDATOR_AUTH_TOKEN: ENV_TOKEN });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n'), ['OAK_VALIDATOR_AUTH_TOKEN (environment)', 'OAK_VALIDATOR_AUTH=environment', `OAK_VALIDATOR_AUTH_TOKEN_FILE=${tokenFileOf(home)}`]);
  await assert.rejects(stat(tokenFileOf(home)), 'no token file is created');
  assert.ok(!`${result.stdout}${result.stderr}`.includes(ENV_TOKEN));
}));

test('a token file other users can read is refused', async () => withDir(async (home) => {
  const file = tokenFileOf(home);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, 'shared-token\n');
  await chmod(file, 0o644);
  const result = shell('oak_auth_ensure', { HOME: home });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /readable by other users\. Run: chmod 600/);
  assert.ok(!result.stderr.includes('shared-token'));
}));

test('oak_vcurl sends the token itself as Authorization, escaped exactly, and nothing without a token', async () => {
  const server = await headerServer();
  try {
    await withDir(async (home) => {
      assert.equal((await shellAsync(`oak_auth_ensure && oak_vcurl -s --max-time 5 "${server.url}" >/dev/null`, { HOME: home })).status, 0);
      assert.equal(server.seen.at(-1), (await readFile(tokenFileOf(home), 'utf8')).trim(), 'no Bearer prefix');
      assert.equal((await shellAsync(`oak_auth_load && oak_vcurl -s --max-time 5 "${server.url}" >/dev/null`, { HOME: home, OAK_VALIDATOR_AUTH_TOKEN: ENV_TOKEN })).status, 0);
      assert.equal(server.seen.at(-1), ENV_TOKEN);
    });
    await withDir(async (home) => {
      const result = await shellAsync(`oak_auth_load && oak_vcurl -s --max-time 5 "${server.url}" >/dev/null && echo "curlrc=\${OAK_VALIDATOR_AUTH_CURLRC:-}"`, { HOME: home });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(server.seen.at(-1), null, 'a cluster launched without a token gets no header');
      assert.equal(result.stdout.trim(), 'curlrc=');
      await assert.rejects(stat(tokenFileOf(home)), 'oak_auth_load never creates a token');
    });
  } finally {
    await server.close();
  }
});

test('oak_auth_refuse_token_java_opts keeps the token off the command line', () => {
  const refused = shell('oak_auth_refuse_token_java_opts "-Xmx1g -Doak.validator.auth.token=abc123"', {});
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /EXTRA_JAVA_OPTS sets oak\.validator\.auth\.token/);
  assert.ok(!refused.stderr.includes('abc123'));
  assert.equal(shell('oak_auth_refuse_token_java_opts "-Xmx1g"', {}).status, 0);
});

test('start-cluster.sh hands every validator the token and records only its source and file', { timeout: 60_000 }, async () => withDir(async (dir) => {
  const tree = path.join(dir, 'modes/mock/validators');
  await mkdir(tree, { recursive: true });
  for (const sub of ['lifecycle', 'debug', 'monitoring']) await cp(path.join(validatorsDir, sub), path.join(tree, sub), { recursive: true });
  // start-cluster.sh checks EXTRA_JAVA_OPTS with the repo's validator config writer (../../../../src from lifecycle/).
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await cp(path.join(repoRoot, 'src/validator-config.mjs'), path.join(dir, 'src/validator-config.mjs'));
  const marker = path.join(dir, 'launched.txt');
  await writeFile(path.join(tree, 'debug/run-validator-node.sh'),
    `#!/bin/bash\necho "node=$1 token=\${OAK_VALIDATOR_AUTH_TOKEN:+set}" >> "${marker}"\n`);
  await chmod(path.join(tree, 'debug/run-validator-node.sh'), 0o755);
  const edgeWorker = path.join(dir, 'edge-worker');
  await mkdir(path.join(edgeWorker, 'src'), { recursive: true });
  await writeFile(path.join(edgeWorker, 'src/ops-api-worker.mjs'),
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(marker)}, \`ops token=\${process.env.OPS_UPSTREAM_AUTH_TOKEN ? 'set' : ''}\\n\`);\n`);
  const root = path.join(dir, 'root');
  await mkdir(path.join(root, 'pids'), { recursive: true });
  await writeFile(path.join(root, 'cluster-keystore.properties'), 'walletAddress=0x00000000000000000000000000000000000000aa\n');
  const port = await freePort();
  const jar = path.join(dir, 'oak-segment-consensus.jar');
  await writeFile(jar, 'jar bytes org/apache/jackrabbit/oak/segment/consensus/config/ValidatorConfiguration.class');
  const env = {
    PATH: process.env.PATH, HOME: dir, CLUSTER_RUNTIME_ROOT: root, OAK_VALIDATOR_HTTP_BASE_PORT: String(port), AERON_CLUSTER_BASE_PORT: '47100',
    OAK_CONSENSUS_JAR: jar, OPS_EDGE_WORKER_DIR: edgeWorker, OPS_PROXY_PORT: String(port + 50),
  };
  const start = (extra = {}) => runAsync([path.join(tree, 'lifecycle/start-cluster.sh'), '--no-caffeinate', '--no-watchdog', '--no-load-observer', '--wait-seconds', '0'], { ...env, ...extra });

  let result = await start({ EXTRA_JAVA_OPTS: '-Doak.validator.auth.token=abc123' });
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /EXTRA_JAVA_OPTS sets oak\.validator\.auth\.token/);
  await assert.rejects(readFile(marker), 'no validator was launched');

  result = await start();
  assert.equal(result.code, 0, result.output);
  const token = (await readFile(tokenFileOf(dir), 'utf8')).trim();
  assert.match(result.output, new RegExp(`Validator auth: token from ${tokenFileOf(dir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const record = await readFile(path.join(root, 'pids/cluster-launch.env'), 'utf8');
  assert.ok(record.split('\n').includes('OAK_VALIDATOR_AUTH=file'), record);
  assert.ok(record.split('\n').includes(`OAK_VALIDATOR_AUTH_TOKEN_FILE=${tokenFileOf(dir)}`), record);
  for (const text of [record, result.output]) assert.ok(!text.includes(token), 'the token is never recorded or printed');
  const deadline = Date.now() + 10_000;
  let launched = '';
  while (Date.now() < deadline && launched.trim().split('\n').length < 4) {
    launched = await readFile(marker, 'utf8').catch(() => '');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.deepEqual(launched.trim().split('\n').sort(), ['node=0 token=set', 'node=1 token=set', 'node=2 token=set', 'ops token=set']);
}));

test('member.sh restarts a member from the recorded token source and refuses records it cannot match', { timeout: 60_000 }, async () => withDir(async (dir) => {
  const root = path.join(dir, 'root');
  await mkdir(path.join(root, 'pids'), { recursive: true });
  const port = await freePort();
  const marker = path.join(dir, 'member.txt');
  const stub = path.join(dir, 'stub-launcher.sh');
  await writeFile(stub, `#!/bin/bash\necho "file=\${OAK_VALIDATOR_AUTH_TOKEN_FILE:-} env=\${OAK_VALIDATOR_AUTH_TOKEN:-}" > "${marker}"\nexec sleep 3\n`);
  await chmod(stub, 0o755);
  const member = path.join(lifecycleDir, 'member.sh');
  const record = (auth) => writeFile(path.join(root, 'pids/cluster-launch.env'),
    ['# test', 'OAK_CLUSTER_SIZE=3', `OAK_VALIDATOR_HTTP_BASE_PORT=${port}`, 'OAK_VALIDATOR_HTTP_PORT_STEP=2', ...auth, ''].join('\n'));
  const env = { PATH: process.env.PATH, HOME: dir, CLUSTER_RUNTIME_ROOT: root, STOP_WAIT_SECONDS: '5', VALIDATOR_SCRIPT: stub };
  const recordedFile = path.join(dir, 'recorded-token');

  await record(['OAK_VALIDATOR_AUTH=file', `OAK_VALIDATOR_AUTH_TOKEN_FILE=${recordedFile}`]);
  let result = await runAsync([member, 'start', '0'], env);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /which is gone\. A new token\s+would not match its peers'/);
  await writeFile(recordedFile, 'recorded-token\n', { mode: 0o600 });
  result = await runAsync([member, 'start', '0'], { ...env, OAK_VALIDATOR_AUTH_TOKEN: 'a-different-token' });
  assert.equal(result.code, 0, result.output);
  assert.equal((await readFile(marker, 'utf8')).trim(), `file=${recordedFile} env=`, 'the recorded file wins over a token in the shell');
  assert.equal((await runAsync([member, 'stop', '0'], env)).code, 0);

  await record(['OAK_VALIDATOR_AUTH=environment', `OAK_VALIDATOR_AUTH_TOKEN_FILE=${recordedFile}`]);
  result = await runAsync([member, 'start', '0'], env);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /launched with OAK_VALIDATOR_AUTH_TOKEN from the environment/);

  await record([]);
  result = await runAsync([member, 'start', '0'], env);
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /launched without a validator auth token/);
}));

test('the Node clients read the token the way the launchers keep it', async () => {
  await withDir(async (home) => {
    assert.equal(validatorAuthTokenFile({ HOME: home }), tokenFileOf(home));
    assert.equal(validatorAuthToken({ HOME: home }), '');
    await mkdir(path.dirname(tokenFileOf(home)), { recursive: true });
    await writeFile(tokenFileOf(home), 'file-token\n');
    assert.equal(validatorAuthToken({ HOME: home }), 'file-token');
    assert.equal(validatorAuthToken({ HOME: home, OAK_VALIDATOR_AUTH_TOKEN: ' env-token ' }), 'env-token');
    assert.equal(validatorAuthToken({ HOME: home, OAK_VALIDATOR_AUTH_TOKEN_FILE: path.join(home, 'missing') }), '');
  });
  const server = await headerServer();
  try {
    await createHttp({ authToken: 'harness-token' }).request(server.url);
    assert.equal(server.seen.at(-1), 'harness-token');
    await createHttp({ authToken: '' }).request(server.url);
    assert.equal(server.seen.at(-1), null);
  } finally {
    await server.close();
  }
});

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
