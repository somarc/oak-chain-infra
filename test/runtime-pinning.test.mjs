// The recorded runtime: members run the JDK and ingress mode the cluster was launched with, ML-DSA keys are
// created from the jar, and long-running helpers detach into their own session. Every run uses temporary
// directories and stand-in `java` binaries and launchers; no validator is started and no port is bound.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lifecycleDir = path.join(repoRoot, 'modes/mock/validators/lifecycle');
const launcher = path.join(repoRoot, 'modes/mock/validators/debug/run-validator-node.sh');

async function executable(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  await chmod(file, 0o755);
}

// A JDK home whose java records its own path and arguments; `version` goes into its release file.
async function stubJdk(dir, version) {
  const home = path.join(dir, `jdk-${version}`);
  await executable(path.join(home, 'bin/java'), '#!/bin/bash\nprintf "%s\\n" "$0" "$@" > "$STUB_ARGS_FILE"\n');
  await writeFile(path.join(home, 'release'), `JAVA_VERSION="${version}"\n`);
  return home;
}

async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-runtime-pin-'));
  const pathJava = path.join(dir, 'path-bin');
  await executable(path.join(pathJava, 'java'), '#!/bin/bash\nprintf "%s\\n" "$0" "$@" > "$STUB_ARGS_FILE"\n');
  const jdk = await stubJdk(dir, '27.0.1.1');
  const workspace = path.join(dir, 'workspace');
  await mkdir(path.join(workspace, 'jackrabbit-oak'), { recursive: true });
  const jar = path.join(dir, 'oak-segment-consensus.jar');
  await writeFile(jar, 'jar bytes');
  const env = (extra = {}) => ({
    CLUSTER_RUNTIME_ROOT: path.join(dir, 'root'),
    HOME: dir,
    OAK_BLOB_AWS_BUCKET: 'pin-test-bucket',
    OAK_BLOB_BACKEND: 'aws',
    OAK_CONSENSUS_JAR: jar,
    OAK_ROOT: workspace,
    PATH: `${pathJava}:${process.env.PATH}`,
    STUB_ARGS_FILE: path.join(dir, 'java-args.txt'),
    ...extra,
  });
  const javaArgs = async () => (await readFile(path.join(dir, 'java-args.txt'), 'utf8')).split('\n');
  return { dir, env, jar, javaArgs, jdk, pathJava };
}

test('run-validator-node.sh runs the pinned JDK and passes the ingress mode; refuses bad values', async () => {
  const { dir, env, javaArgs, jdk, pathJava } = await fixture();
  try {
    const run = (extra) => spawnSync('bash', [launcher, '0'], { encoding: 'utf8', env: env(extra), timeout: 20_000 });

    const pinned = run({ OAK_CONSENSUS_INGRESS_AUTH: 'ml-dsa-65', OAK_JAVA_HOME: jdk });
    assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
    assert.ok(pinned.stdout.includes(`Java: 27.0.1.1 (${jdk})`), pinned.stdout);
    assert.match(pinned.stdout, /Ingress Auth: ML-DSA-65/);
    let args = await javaArgs();
    assert.equal(args[0], path.join(jdk, 'bin/java'), 'the pinned JDK runs, not the java on PATH');
    assert.ok(args.includes('-Doak.consensus.ingressAuth=ml-dsa-65'));

    const unpinned = run({});
    assert.equal(unpinned.status, 0, unpinned.stdout + unpinned.stderr);
    assert.match(unpinned.stdout, /Java: java on PATH/);
    args = await javaArgs();
    assert.equal(args[0], path.join(pathJava, 'java'));
    assert.equal(args.some((arg) => arg.startsWith('-Doak.consensus.ingressAuth')), false, 'ingress off adds no flag');

    const noJdk = run({ OAK_JAVA_HOME: path.join(dir, 'no-such-jdk') });
    assert.equal(noJdk.status, 1);
    assert.match(noJdk.stdout, /OAK_JAVA_HOME has no bin\/java/);
    const badMode = run({ OAK_CONSENSUS_INGRESS_AUTH: 'on' });
    assert.equal(badMode.status, 1);
    assert.match(badMode.stdout, /must be off or ml-dsa-65, not on/);
  } finally {
    await rm(dir, { force: true, recursive: true });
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

test('member.sh restarts a member with the recorded JDK and ingress mode and refuses another', { timeout: 30_000 }, async () => {
  const { dir, env, jdk } = await fixture();
  const root = path.join(dir, 'member-root');
  const port = await freePort();
  try {
    await mkdir(path.join(root, 'pids'), { recursive: true });
    await writeFile(path.join(root, 'auth-token'), 'member-token\n', { mode: 0o600 });
    await writeFile(path.join(root, 'pids/cluster-launch.env'), [
      '# test', 'OAK_CLUSTER_SIZE=3', `OAK_VALIDATOR_HTTP_BASE_PORT=${port}`, 'OAK_VALIDATOR_HTTP_PORT_STEP=2',
      `OAK_JAVA_HOME=${jdk}`, 'OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65',
      'OAK_VALIDATOR_AUTH=file', `OAK_VALIDATOR_AUTH_TOKEN_FILE=${path.join(root, 'auth-token')}`, '',
    ].join('\n'));
    const stub = path.join(dir, 'stub-launcher.sh');
    await executable(stub, '#!/bin/bash\necho "$OAK_JAVA_HOME|$OAK_CONSENSUS_INGRESS_AUTH" > "$STUB_ARGS_FILE.member"\nexec sleep 3\n');
    const member = (extra) => spawnSync('bash', [path.join(lifecycleDir, 'member.sh'), 'start', '0'], {
      encoding: 'utf8',
      env: { ...env({ OAK_CONSENSUS_JAR: '' }), CLUSTER_RUNTIME_ROOT: root, VALIDATOR_SCRIPT: stub, ...extra },
      timeout: 20_000,
    });
    const drift = member({ OAK_JAVA_HOME: path.join(dir, 'other-jdk') });
    assert.equal(drift.status, 1, 'another JDK exported in the shell is refused, not silently used');
    assert.match(drift.stdout, /A member must run the JDK and ingress mode its peers run/);
    const started = member({});
    assert.equal(started.status, 0, started.stdout + started.stderr);
    assert.ok(started.stdout.includes(`Java: ${jdk}`), started.stdout);
    assert.equal((await readFile(path.join(dir, 'java-args.txt.member'), 'utf8')).trim(), `${jdk}|ml-dsa-65`);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

function sourced(script, env) {
  return spawnSync('bash', ['-c', `source "${lifecycleDir}/lib/java-runtime.sh"; source "${lifecycleDir}/lib/ingress-auth.sh"; source "${lifecycleDir}/lib/detach.sh"; ${script}`], {
    encoding: 'utf8', env, timeout: 20_000,
  });
}

test('ingress keys: one identity per member from the jar, and a trusted keys file listing exactly them', async () => {
  const { dir, jar } = await fixture();
  try {
    const root = path.join(dir, 'root');
    const jdk = path.join(dir, 'tool-jdk');
    // Stand-in ValidatorPqIdentity: java -cp JAR CLASS IDENTITY LABEL; logs first, prints the key line last.
    await executable(path.join(jdk, 'bin/java'), '#!/bin/bash\n[ "$3" = org.apache.jackrabbit.oak.segment.consensus.security.ValidatorPqIdentity ] || exit 9\ntouch "$4"\necho "12:00 INFO created $4"\necho "$5 KEY$5"\n');
    const env = { HOME: dir, OAK_JAVA_HOME: jdk, PATH: process.env.PATH };

    const ok = sourced(`oak_ingress_keys_ensure "${root}" "${jar}" 0 1 2`, env);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /ML-DSA-65, 3 members trusted/);
    assert.equal(await readFile(path.join(root, 'pq-trusted-keys.txt'), 'utf8'),
      'validator-0 KEYvalidator-0\nvalidator-1 KEYvalidator-1\nvalidator-2 KEYvalidator-2\n');
    for (const node of [0, 1, 2]) await stat(path.join(root, `validator-${node}/pq-identity.properties`));

    await executable(path.join(jdk, 'bin/java'), '#!/bin/bash\necho "Error: could not find or load main class"\n');
    const old = await readFile(path.join(root, 'pq-trusted-keys.txt'), 'utf8');
    const broken = sourced(`oak_ingress_keys_ensure "${root}" "${jar}" 0 1 2`, env);
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /no ML-DSA-65 identity for validator-0/);
    assert.equal(await readFile(path.join(root, 'pq-trusted-keys.txt'), 'utf8'), old, 'a failed rebuild leaves the last good file');

    const noJar = sourced(`oak_ingress_keys_ensure "${root}" "${path.join(dir, 'missing.jar')}" 0`, env);
    assert.equal(noJar.status, 1);
    assert.match(noJar.stdout, /missing .*missing\.jar/);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('oak_detach keeps a process alive when its launcher\'s whole process group is killed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-detach-'));
  const pidFile = path.join(dir, 'pids/sleeper.pid');
  let pid = null;
  try {
    // The launcher leads its own group (like a background agent shell); it detaches a sleeper, then lingers.
    const launcherShell = spawn('bash', ['-c', `source "${lifecycleDir}/lib/detach.sh"; oak_detach "${pidFile}" "${path.join(dir, 'logs/sleeper.log')}" sleep 30; sleep 30`], {
      detached: true, env: { HOME: dir, PATH: process.env.PATH }, stdio: 'ignore',
    });
    const deadline = Date.now() + 10_000;
    while (!pid && Date.now() < deadline) {
      pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim()) || null;
      if (!pid) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(pid, 'pid file written');
    process.kill(-launcherShell.pid, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.doesNotThrow(() => process.kill(pid, 0), 'the detached process survives the group kill');
    await stat(path.join(dir, 'logs/sleeper.log'));
  } finally {
    if (pid) {
      try { process.kill(pid, 'SIGTERM'); } catch (_error) { /* gone */ }
    }
    await rm(dir, { force: true, recursive: true });
  }
});

test('start-services.sh starts only what is asked and rejects unknown options', () => {
  const script = path.join(lifecycleDir, 'start-services.sh');
  const none = spawnSync('bash', [script, '--no-caffeinate', '--no-watchdog', '--no-load-observer'], {
    encoding: 'utf8', env: { HOME: os.tmpdir(), PATH: process.env.PATH }, timeout: 10_000,
  });
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.equal(none.stdout, '');
  const bad = spawnSync('bash', [script, '--everything'], { encoding: 'utf8', env: { HOME: os.tmpdir(), PATH: process.env.PATH }, timeout: 10_000 });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Unknown option: --everything/);
});

test('start-cluster.sh records the JDK, refuses a bad one, and starts the services under its own runtime root', { timeout: 60_000 }, async () => {
  const { dir, env } = await fixture();
  try {
    const tree = path.join(dir, 'tree');
    for (const sub of ['lifecycle', 'debug', 'monitoring']) {
      await cp(path.join(repoRoot, 'modes/mock/validators', sub), path.join(tree, sub), { recursive: true });
    }
    await executable(path.join(tree, 'debug/run-validator-node.sh'), '#!/bin/bash\nexit 0\n');
    const services = path.join(dir, 'services.txt');
    await executable(path.join(tree, 'lifecycle/start-services.sh'),
      `#!/bin/bash\necho "$CLUSTER_RUNTIME_ROOT|$PID_DIR|$LOG_DIR|$*" > "${services}"\n`);
    // A JDK whose java reports its own java.home, as start-cluster.sh reads it.
    const jdk = path.join(dir, 'jdk-resolvable');
    await executable(path.join(jdk, 'bin/java'), `#!/bin/bash\necho "    java.home = ${jdk}" >&2\n`);
    await writeFile(path.join(jdk, 'release'), 'JAVA_VERSION="27.0.1.1"\n');
    const root = path.join(dir, 'root');
    await mkdir(path.join(root, 'pids'), { recursive: true });
    await writeFile(path.join(root, 'cluster-keystore.properties'), 'walletAddress=0x00000000000000000000000000000000000000aa\n');
    const port = await freePort();
    const start = (extra) => new Promise((resolve) => {
      const child = spawn('bash', [path.join(tree, 'lifecycle/start-cluster.sh'), '--no-caffeinate', '--wait-seconds', '0'], {
        env: env({ AERON_CLUSTER_BASE_PORT: '47300', CLUSTER_RUNTIME_ROOT: root, OAK_BLOB_AWS_BUCKET: '', OAK_BLOB_BACKEND: '',
          OAK_VALIDATOR_HTTP_BASE_PORT: String(port), OPS_EDGE_WORKER_DIR: path.join(dir, 'no-edge-worker'), ...extra }),
      });
      let output = '';
      child.stdout.on('data', (chunk) => { output += chunk; });
      child.stderr.on('data', (chunk) => { output += chunk; });
      child.on('close', (code) => resolve({ code, output }));
    });

    const bad = await start({ OAK_JAVA_HOME: path.join(dir, 'missing-jdk') });
    assert.equal(bad.code, 1, bad.output);
    assert.match(bad.output, /OAK_JAVA_HOME has no bin\/java/);
    await assert.rejects(readFile(services), 'nothing was started');

    const good = await start({ OAK_JAVA_HOME: jdk });
    assert.equal(good.code, 0, good.output);
    assert.match(good.output, /• Java: 27\.0\.1\.1 /);
    const record = (await readFile(path.join(root, 'pids/cluster-launch.env'), 'utf8')).split('\n');
    assert.ok(record.includes(`OAK_JAVA_HOME=${jdk}`), record.join('\n'));
    assert.ok(record.includes('OAK_CONSENSUS_INGRESS_AUTH=off'), record.join('\n'));
    assert.equal((await readFile(services, 'utf8')).trim(), `${root}|${root}/pids|${root}/logs|--no-caffeinate`,
      'the services watch this runtime root, not ~/oak-chain');
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
