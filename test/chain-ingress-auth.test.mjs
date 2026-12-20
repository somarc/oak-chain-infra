// Chain-backed validators (local, sepolia) refuse to start without ML-DSA-65 Aeron ingress authentication
// (oak-segment-consensus StartupPreflightCoordinator), so the launchers default to it and refuse off. Every case
// stops at a refusal before any key, store or validator exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
