// Chain-backed validators (local, sepolia) refuse to start without ML-DSA-65 Aeron ingress authentication
// (oak-segment-consensus StartupPreflightCoordinator), so the launchers default to it and refuse off. Every case
// stops at a refusal before any key, store or validator exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mockStart = path.join(repoRoot, 'modes/mock/validators/lifecycle/start-cluster.sh');
const sepoliaStart = path.join(repoRoot, 'modes/sepolia/validators/lifecycle/start-cluster.sh');

async function withRoot(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'oak-chain-ingress-'));
  try {
    return await fn(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

test('the mock launcher needs ml-dsa-65 ingress when a member is chain-backed, and defaults to it', async () => withRoot(async (root) => {
  const jar = path.join(root, 'fake.jar');
  await writeFile(jar, 'not a jar');
  const base = { CLUSTER_RUNTIME_ROOT: root, HOME: root, OAK_CONSENSUS_JAR: jar, OAK_VALIDATOR_HTTP_BASE_PORT: '1', PATH: process.env.PATH };
  const mixed = { OAK_MIXED_MEMBER: '2', OAK_MIXED_MEMBER_CONTRACT_ADDRESS: `0x${'5f'.repeat(20)}`, OAK_MIXED_MEMBER_RPC_URL: 'http://127.0.0.1:8545' };
  const run = (env) => spawnSync('bash', [mockStart, '--no-caffeinate'], { encoding: 'utf8', env: { ...base, ...env } });

  for (const env of [{ OAK_BLOCKCHAIN_MODE: 'local' }, { ...mixed, OAK_MIXED_MEMBER_MODE: 'local' }]) {
    const off = run({ ...env, OAK_CONSENSUS_INGRESS_AUTH: 'off' });
    assert.equal(off.status, 1, off.stdout + off.stderr);
    assert.match(off.stdout, /Payment mode local needs OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65/);
    assert.doesNotMatch(off.stdout, /Starting validator/);
  }

  // Unset, the cluster gets ml-dsa-65 and the launch goes on to the mixed-mode --fresh check.
  for (const env of [{ ...mixed, OAK_BLOCKCHAIN_MODE: 'local', OAK_MIXED_MEMBER_MODE: 'mock' }, { ...mixed, OAK_MIXED_MEMBER_MODE: 'local' }]) {
    const unset = run(env);
    assert.equal(unset.status, 1, unset.stdout + unset.stderr);
    assert.doesNotMatch(unset.stdout, /needs OAK_CONSENSUS_INGRESS_AUTH/);
    assert.match(unset.stdout, /A mixed-mode launch needs --fresh/);
  }

  // A mock-only cluster may still run ingress off (it goes on to the mixed-mode checks).
  const mockOnly = run({ ...mixed, OAK_CONSENSUS_INGRESS_AUTH: 'off' });
  assert.equal(mockOnly.status, 1, mockOnly.stdout + mockOnly.stderr);
  assert.doesNotMatch(mockOnly.stdout, /needs OAK_CONSENSUS_INGRESS_AUTH/);
  assert.match(mockOnly.stdout, /must name another payment mode/);
}));

test('the Sepolia launcher refuses ingress off and defaults to ml-dsa-65', async () => withRoot(async (root) => {
  const config = path.join(root, 'sepolia.env');
  await writeFile(config, `OAK_BLOCKCHAIN_RPC_URL=https://rpc.example.invalid\nOAK_BLOCKCHAIN_CONTRACT_ADDRESS=0x${'11'.repeat(20)}\n`);
  const run = (env) => spawnSync('bash', [sepoliaStart, '--config', config, '--no-caffeinate'],
    { encoding: 'utf8', env: { HOME: root, PATH: process.env.PATH, ...env } });

  const off = run({ OAK_CONSENSUS_INGRESS_AUTH: 'off' });
  assert.equal(off.status, 1, off.stdout + off.stderr);
  assert.match(off.stdout, /Sepolia validators need OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65, not off/);
  assert.doesNotMatch(off.stdout, /Blob storage|Starting validator/);

  // Unset, ingress is ml-dsa-65 and the launch goes on to the next check, the cluster size.
  const unset = run({ OAK_CLUSTER_SIZE: '4' });
  assert.equal(unset.status, 1, unset.stdout + unset.stderr);
  assert.doesNotMatch(unset.stdout, /need OAK_CONSENSUS_INGRESS_AUTH/);
  assert.match(unset.stdout, /Invalid OAK_CLUSTER_SIZE=4/);
}));

// --- Keys from the jar and environment the validators run with --------------------------------------------------
// Stand-in binaries only: `java` logs its arguments and VALIDATOR_WALLET_PASSPHRASE and prints a trusted-keys line
// only when STUB_KEYS is set; `node` fails, so a validator launcher stops before it writes a config or runs java.

const lifecycleLib = path.join(repoRoot, 'modes/mock/validators/lifecycle/lib');
const memberScript = path.join(repoRoot, 'modes/mock/validators/lifecycle/member.sh');
const JAR_TARGET = 'jackrabbit-oak/oak-segment-consensus/target';
const CONFIG_CLASS = 'org/apache/jackrabbit/oak/segment/consensus/config/ValidatorConfiguration.class';

async function put(file, text, mode = 0o644) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, { mode });
}

async function stubBin(dir) {
  const bin = path.join(dir, 'stub-bin');
  await put(path.join(bin, 'java'), [
    '#!/bin/bash',
    'printf "%s\\n" "args:$*" "passphrase:${VALIDATOR_WALLET_PASSPHRASE:-}" >> "$STUB_LOG"',
    'echo "12:00 INFO stand-in ValidatorPqIdentity"',
    '[ -z "${STUB_KEYS:-}" ] || echo "$5 KEY-$5"',
    '',
  ].join('\n'), 0o755);
  await put(path.join(bin, 'node'), '#!/bin/bash\necho "stand-in node: no config written"\nexit 1\n', 0o755);
  return bin;
}

const bashLib = (script, env) => spawnSync('bash', ['-c', `set -euo pipefail; source "${lifecycleLib}/java-runtime.sh"; source "${lifecycleLib}/ingress-auth.sh"; ${script}`],
  { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

test('the shared workspace search finds the jar the validators run: -standalone, script-relative and cwd fallbacks', async () => withRoot(async (tmp) => {
  const root = await realpath(tmp); // the cwd candidate is named by the shell's physical working directory
  const ws = path.join(root, 'ws');
  const base = path.join(root, 'base');
  const cwd = path.join(root, 'cwd');
  await put(path.join(ws, 'jackrabbit-oak/oak-parent/pom.xml'), '<project>\n  <version>9.9-SNAPSHOT</version>\n</project>\n');
  await mkdir(cwd, { recursive: true });
  const search = (extra = {}) => spawnSync('bash', ['-c', `source "${lifecycleLib}/workspace.sh"; oak_consensus_jar_search "$1" "$2" "$(oak_version "$1")"`, 'x', ws, base],
    { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...extra } });
  const jar = (dir, name) => path.join(dir, JAR_TARGET, name);

  let result = search();
  assert.equal(result.status, 1, 'no jar anywhere');
  assert.equal(result.stdout, '');

  await put(jar(cwd, 'oak-segment-consensus-9.9-SNAPSHOT-standalone.jar'), 'jar');
  assert.equal(search().stdout.trim(), jar(cwd, 'oak-segment-consensus-9.9-SNAPSHOT-standalone.jar'), 'cwd, standalone');
  await put(jar(base, 'oak-segment-consensus.jar'), 'jar');
  assert.equal(search().stdout.trim(), jar(base, 'oak-segment-consensus.jar'), 'script-relative before cwd');
  await put(jar(ws, 'oak-segment-consensus-9.9-SNAPSHOT-standalone.jar'), 'jar');
  assert.equal(search().stdout.trim(), jar(ws, 'oak-segment-consensus-9.9-SNAPSHOT-standalone.jar'), 'workspace standalone, versioned from its pom');
  await put(jar(ws, 'oak-segment-consensus.jar'), 'jar');
  assert.equal(search().stdout.trim(), jar(ws, 'oak-segment-consensus.jar'), 'the shaded name first');

  // oak_workspace_root: OAK_ROOT when it holds jackrabbit-oak, else the nearest ancestor that does.
  const rootOf = (start, extra) => spawnSync('bash', ['-c', `source "${lifecycleLib}/workspace.sh"; oak_workspace_root "$1"`, 'x', start],
    { encoding: 'utf8', env: { PATH: process.env.PATH, ...extra } }).stdout.trim();
  await mkdir(path.join(ws, 'a/b'), { recursive: true });
  assert.equal(rootOf(path.join(ws, 'a/b'), {}), ws);
  assert.equal(rootOf(path.join(ws, 'a/b'), { OAK_ROOT: root }), ws, 'an OAK_ROOT without jackrabbit-oak is ignored');
  const elsewhere = path.join(root, 'elsewhere');
  await mkdir(elsewhere);
  assert.equal(rootOf(elsewhere, { OAK_ROOT: ws }), ws);
  assert.equal(rootOf(elsewhere, {}), '');
}));

test('oak_ingress_keys_ensure seals identities with the .env.local passphrase the validators load', async () => withRoot(async (root) => {
  const ws = path.join(root, 'ws');
  const log = path.join(root, 'java.log');
  const jar = path.join(root, 'consensus.jar');
  await writeFile(jar, 'jar');
  await mkdir(path.join(ws, 'jackrabbit-oak'), { recursive: true });
  await put(path.join(ws, '.env.local'), 'VALIDATOR_WALLET_PASSPHRASE=from-env-local\necho "noise from .env.local"\n');
  const bin = await stubBin(root);
  const env = { PATH: `${bin}:${process.env.PATH}`, STUB_KEYS: '1', STUB_LOG: log };
  const passphrases = async () => (await readFile(log, 'utf8')).split('\n').filter((line) => line.startsWith('passphrase:'));

  const sealed = bashLib(`oak_ingress_keys_ensure --workspace "${ws}" "${root}/rt" "${jar}" 0 1; echo "after:\${VALIDATOR_WALLET_PASSPHRASE:-unset}"`, env);
  assert.equal(sealed.status, 0, sealed.stdout + sealed.stderr);
  assert.deepEqual(await passphrases(), ['passphrase:from-env-local', 'passphrase:from-env-local']);
  assert.equal(await readFile(path.join(root, 'rt/pq-trusted-keys.txt'), 'utf8'), 'validator-0 KEY-validator-0\nvalidator-1 KEY-validator-1\n');
  assert.match(sealed.stdout, /after:unset/, '.env.local is loaded for the key tool only');
  assert.match(sealed.stdout, /ML-DSA-65, 2 members trusted/);

  // .env.local wins over the launcher's environment, as it does in the validator; no workspace, no .env.local.
  await rm(log);
  assert.equal(bashLib(`oak_ingress_keys_ensure --workspace "${ws}" "${root}/rt" "${jar}" 0`, { ...env, VALIDATOR_WALLET_PASSPHRASE: 'shell' }).status, 0);
  assert.deepEqual(await passphrases(), ['passphrase:from-env-local']);
  await rm(log);
  assert.equal(bashLib(`oak_ingress_keys_ensure --workspace "" "${root}/rt" "${jar}" 0 && oak_ingress_keys_ensure "${root}/rt" "${jar}" 0`, env).status, 0);
  assert.deepEqual(await passphrases(), ['passphrase:', 'passphrase:']);
}));

// The Sepolia launcher sets OAK_ROOT from its own location, so it runs from a copy of modes/ inside a temporary
// workspace: OAK_ROOT is that workspace, and nothing outside the temporary directory is searched or written.
async function sepoliaWorkspace(root) {
  const ws = path.join(root, 'ws');
  await cp(path.join(repoRoot, 'modes'), path.join(ws, 'oak-chain-infra/modes'), { recursive: true });
  await put(path.join(ws, 'jackrabbit-oak/oak-parent/pom.xml'), '<project>\n  <version>9.9-SNAPSHOT</version>\n</project>\n');
  await put(path.join(ws, '.env.local'), 'VALIDATOR_WALLET_PASSPHRASE=from-env-local\n');
  const home = path.join(root, 'home');
  // An existing cluster wallet: the launcher does not generate one.
  await put(path.join(home, 'oak-chain/cluster-keystore.properties'), `walletAddress=0x${'ab'.repeat(20)}\n`);
  const config = path.join(root, 'sepolia.env');
  await writeFile(config, `OAK_BLOCKCHAIN_RPC_URL=https://rpc.example.invalid\nOAK_BLOCKCHAIN_CONTRACT_ADDRESS=0x${'11'.repeat(20)}\n`);
  const bin = await stubBin(root);
  const log = path.join(root, 'java.log');
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log };
  const sepolia = path.join(ws, 'oak-chain-infra/modes/sepolia/validators');
  const launch = (extra = {}) => spawnSync('bash', [path.join(sepolia, 'lifecycle/start-cluster.sh'), '--config', config, '--no-caffeinate', '--no-watchdog', '--no-load-observer'],
    { cwd: root, encoding: 'utf8', env: { ...env, ...extra } });
  const validator = (extra = {}) => spawnSync('bash', [path.join(sepolia, 'debug/run-validator-node.sh'), '0'],
    { cwd: root, encoding: 'utf8', env: { ...env, MODE_CONFIG_FILE: config, OAK_ROOT: ws, ...extra } });
  return { config, home, launch, log, validator, ws };
}

test('the Sepolia launcher creates ingress keys from the jar and .env.local its validators use, then stops on a failed key', async () => withRoot(async (root) => {
  const { home, launch, log, validator, ws } = await sepoliaWorkspace(root);
  const standalone = path.join(ws, JAR_TARGET, 'oak-segment-consensus-9.9-SNAPSHOT-standalone.jar');

  // No jar where the validators look: refused before any key tool runs.
  let result = launch();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /Cannot find oak-segment-consensus\.jar where the validators look for it/);
  assert.ok(result.stdout.includes(standalone), result.stdout);
  assert.doesNotMatch(result.stdout, /Starting validator/);
  assert.equal(spawnSync('test', ['-e', log]).status, 1, 'java never ran');

  // Only the -standalone jar: the launcher hands it to oak_ingress_keys_ensure with the .env.local passphrase. The
  // stand-in key tool returns no key, so the launch stops there, before any validator.
  await put(standalone, `jar ${CONFIG_CLASS}`);
  result = launch();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /Ingress auth: no ML-DSA-65 identity for validator-0/);
  assert.doesNotMatch(result.stdout, /Starting validator/);
  const calls = (await readFile(log, 'utf8')).trim().split('\n');
  assert.deepEqual(calls, [
    `args:-cp ${standalone} org.apache.jackrabbit.oak.segment.consensus.security.ValidatorPqIdentity ${home}/oak-chain/validator-0/pq-identity.properties validator-0`,
    'passphrase:from-env-local',
  ]);

  // The Sepolia validator resolves the same jar and loads the same .env.local (stand-in node stops it before java).
  const run = validator();
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /Loading environment variables from \.env\.local/);
  assert.ok(run.stdout.includes(`Consensus JAR: ${standalone}\n`), run.stdout);
  assert.match(run.stdout, /stand-in node/);
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 2, 'the validator never ran java');

  // OAK_CONSENSUS_JAR overrides the search for both.
  const override = path.join(root, 'override.jar');
  await writeFile(override, `jar ${CONFIG_CLASS}`);
  await rm(log);
  result = launch({ OAK_CONSENSUS_JAR: override });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(await readFile(log, 'utf8'), new RegExp(`^args:-cp ${override} `));
}));

test('the mock launcher reads payment modes case-insensitively, as the validator does', async () => withRoot(async (root) => {
  const jar = path.join(root, 'fake.jar');
  await writeFile(jar, 'not a jar');
  const base = { CLUSTER_RUNTIME_ROOT: root, HOME: root, OAK_CONSENSUS_JAR: jar, OAK_VALIDATOR_HTTP_BASE_PORT: '1', PATH: process.env.PATH };
  const mixed = { OAK_MIXED_MEMBER: '2', OAK_MIXED_MEMBER_CONTRACT_ADDRESS: `0x${'5f'.repeat(20)}`, OAK_MIXED_MEMBER_RPC_URL: 'http://127.0.0.1:8545' };
  const run = (env) => spawnSync('bash', [mockStart, '--no-caffeinate'], { encoding: 'utf8', env: { ...base, ...mixed, OAK_CONSENSUS_INGRESS_AUTH: 'off', ...env } });

  // Mock in any case is mock: ingress off is allowed and the launch goes on to the mixed-mode --fresh check.
  for (const env of [{ OAK_BLOCKCHAIN_MODE: 'MOCK', OAK_MIXED_MEMBER_MODE: 'mock' }, { OAK_MIXED_MEMBER_MODE: ' Mock ' }]) {
    const result = run(env);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /needs OAK_CONSENSUS_INGRESS_AUTH/, JSON.stringify(env));
    assert.match(result.stdout, /A mixed-mode launch needs --fresh/);
  }
  const local = run({ OAK_MIXED_MEMBER_MODE: 'Local' });
  assert.equal(local.status, 1, local.stdout + local.stderr);
  assert.match(local.stdout, /Payment mode Local needs OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65/);
}));

test('member.sh refuses to restart a member of a chain-backed cluster launched with ingress off', async () => withRoot(async (root) => {
  const record = path.join(root, 'pids/cluster-launch.env');
  const env = {
    CLUSTER_RUNTIME_ROOT: root, HOME: root, OAK_VALIDATOR_AUTH_TOKEN: 'member-token', PATH: process.env.PATH,
    // Never started: a passing check ends at "Validator launcher not found".
    VALIDATOR_SCRIPT: path.join(root, 'no-such-validator.sh'),
  };
  const member = async (lines, ...args) => {
    await put(record, `${['OAK_CLUSTER_SIZE=3', 'OAK_VALIDATOR_HTTP_BASE_PORT=1', 'OAK_VALIDATOR_HTTP_PORT_STEP=2', 'OAK_VALIDATOR_AUTH=environment', ...lines].join('\n')}\n`);
    return spawnSync('bash', [memberScript, ...args], { encoding: 'utf8', env });
  };

  for (const [lines, shown] of [
    [['OAK_BLOCKCHAIN_MODE=local', 'OAK_CONSENSUS_INGRESS_AUTH=off'], /payment mode local with Aeron ingress off/],
    [['OAK_BLOCKCHAIN_MODE=sepolia'], /payment mode sepolia with Aeron ingress off/],
    [['OAK_BLOCKCHAIN_MODE=mock', 'OAK_MIXED_MEMBER=2', 'OAK_MIXED_MEMBER_MODE=Local', 'OAK_CONSENSUS_INGRESS_AUTH=off'], /payment mode Local with Aeron ingress off/],
  ]) {
    for (const action of ['start', 'restart']) {
      const result = await member(lines, action, '0');
      assert.equal(result.status, 1, `${action} ${lines}: ${result.stdout}${result.stderr}`);
      assert.match(result.stdout, shown);
      assert.match(result.stdout, /Stop the whole cluster \(stop-cluster\.sh\)\s+and relaunch it with start-cluster\.sh/);
      assert.doesNotMatch(result.stdout, /Stopping|not running|Validator launcher/, 'refused before stopping or starting anything');
    }
    const stop = await member(lines, 'stop', '0');
    assert.equal(stop.status, 0, stop.stdout + stop.stderr);
    assert.match(stop.stdout, /validator-0 is not running/);
  }

  for (const lines of [['OAK_BLOCKCHAIN_MODE=local', 'OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65'], ['OAK_BLOCKCHAIN_MODE=Mock', 'OAK_CONSENSUS_INGRESS_AUTH=off'], ['OAK_BLOCKCHAIN_MODE=mock']]) {
    const result = await member(lines, 'start', '0');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /Aeron ingress/, String(lines));
    assert.match(result.stdout, /Validator launcher not found/);
  }
}));
