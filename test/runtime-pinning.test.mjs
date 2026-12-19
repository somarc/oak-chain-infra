// The recorded runtime: members run the JDK and ingress mode the cluster was launched with, ML-DSA keys are
// created from the jar, and long-running helpers detach into their own session. Every run uses temporary
// directories and stand-in `java` binaries and launchers; no validator is started and no port is bound.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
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
  await writeFile(jar, 'jar bytes org/apache/jackrabbit/oak/segment/consensus/config/ValidatorConfiguration.class');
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

const AERON_PID = 'org.apache.jackrabbit.oak.segment.consensus.aeron.AeronClusterConfig';

test('run-validator-node.sh runs the pinned JDK and writes the ingress mode into the config; refuses bad values', async () => {
  const { dir, env, javaArgs, jdk, pathJava } = await fixture();
  try {
    const run = (extra) => spawnSync('bash', [launcher, '0'], { encoding: 'utf8', env: env(extra), timeout: 20_000 });
    const configDir = path.join(dir, 'root/validator-0/config');
    const aeron = async () => JSON.parse(await readFile(path.join(configDir, `${AERON_PID}.cfg.json`), 'utf8'));
    // The unread queue cfg the previous launcher wrote: replaced, not kept beside the new files.
    await mkdir(configDir, { recursive: true });
    await writeFile(path.join(configDir, 'org.apache.jackrabbit.oak.segment.consensus.queue.ProposalQueueTuningService.cfg'), 'max_message_batch=25\n');

    const pinned = run({ OAK_CONSENSUS_INGRESS_AUTH: 'ml-dsa-65', OAK_JAVA_HOME: jdk });
    assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
    assert.ok(pinned.stdout.includes(`Java: 27.0.1.1 (${jdk})`), pinned.stdout);
    assert.match(pinned.stdout, /Ingress Auth: ML-DSA-65/);
    assert.ok(pinned.stdout.includes(`Config Dir: ${configDir}`), pinned.stdout);
    let args = await javaArgs();
    assert.equal(args[0], path.join(jdk, 'bin/java'), 'the pinned JDK runs, not the java on PATH');
    assert.equal((await aeron()).ingressAuth, 'ml-dsa-65');
    assert.equal(args[args.indexOf('--config') + 1], configDir, 'the validator reads the directory the launcher wrote');
    assert.deepEqual(args.filter((arg) => arg.startsWith('-D')).map((arg) => arg.split('=')[0]), ['-Daeron.dir', '-Daeron.rcv.initial.window.length'],
      'only JVM and Aeron options stay on the command line');
    assert.deepEqual(await aeron(), {
      basePort: 9000, clusterEnvironment: 'test', enabled: true, hostnames: ['localhost', 'localhost', 'localhost'], ingressAuth: 'ml-dsa-65',
      maxConcurrentSessions: 32, nodeId: 0, peerProbeMode: 'http', peerUrls: ['http://localhost:8092', 'http://localhost:8094'],
      selfUrl: 'http://localhost:8090', sessionTimeoutSeconds: 30, socketReceiveBufferBytes: 1048576, socketSendBufferBytes: 1048576,
    });
    const files = (await readdir(configDir)).sort();
    assert.ok(files.every((name) => name.endsWith('.cfg.json')), `no stale .cfg left: ${files.join(', ')}`);
    const queue = JSON.parse(await readFile(path.join(configDir, 'org.apache.jackrabbit.oak.segment.consensus.queue.ProposalQueueTuningConfig.cfg.json'), 'utf8'));
    assert.equal(queue['max.message.batch'], 25);
    const token = JSON.parse(await readFile(path.join(configDir, 'org.apache.jackrabbit.oak.segment.consensus.config.TokenAuthTuningConfig.cfg.json'), 'utf8'));
    assert.deepEqual(token, { 'auth.token': '$[env:OAK_VALIDATOR_AUTH_TOKEN]' }, 'the token only as a reference');

    const unpinned = run({});
    assert.equal(unpinned.status, 0, unpinned.stdout + unpinned.stderr);
    assert.match(unpinned.stdout, /Java: java on PATH/);
    args = await javaArgs();
    assert.equal(args[0], path.join(pathJava, 'java'));
    assert.equal((await aeron()).ingressAuth, undefined, 'ingress off: the validator default, nothing written');

    const sharded = run({ OAK_SHARDING_LOCAL_PREFIXES: '00-7f', OAK_SHARDING_REMOTE_ROUTES: '80-ff=http://127.0.0.1:8190', EXTRA_JAVA_OPTS: '-Xmx1g' });
    assert.equal(sharded.status, 0, sharded.stdout + sharded.stderr);
    assert.ok((await javaArgs()).includes('-Xmx1g'), 'EXTRA_JAVA_OPTS still reaches the JVM');
    const sharding = JSON.parse(await readFile(path.join(configDir, 'org.apache.jackrabbit.oak.segment.consensus.sharding.ShardingTuningConfig.cfg.json'), 'utf8'));
    assert.deepEqual(sharding, { enabled: true, 'local.prefixes': '00-7f', 'remote.routes': '80-ff=http://127.0.0.1:8190' });

    await rm(path.join(dir, 'java-args.txt'), { force: true });
    const legacy = run({ EXTRA_JAVA_OPTS: '-Xmx1g -Doak.sharding.local.prefixes=00-7f -Doak.gc.backoff=0' });
    assert.equal(legacy.status, 1, 'a validator -D option is refused, not silently ignored');
    assert.match(legacy.stderr, /-Doak\.sharding\.local\.prefixes: export OAK_SHARDING_LOCAL_PREFIXES instead/);
    await assert.rejects(readFile(path.join(dir, 'java-args.txt')), 'java never ran');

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
    assert.match(started.stdout, /The cluster was started on JDK 27, not 25; restart the whole cluster to move it/,
      'a restart keeps its peers\' JDK and says so');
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

// A copy of the lifecycle scripts whose members and services are stand-ins, a JDK that reports its own home and a
// runtime root with a cluster wallet. start(extra) runs start-cluster.sh there and resolves { code, output }.
async function clusterTree(dir, env) {
  const tree = path.join(dir, 'tree/modes/mock/validators');
  for (const sub of ['lifecycle', 'debug', 'monitoring']) {
    await cp(path.join(repoRoot, 'modes/mock/validators', sub), path.join(tree, sub), { recursive: true });
  }
  // start-cluster.sh checks EXTRA_JAVA_OPTS with the repo's validator config writer (../../../../src from lifecycle/).
  await mkdir(path.join(dir, 'tree/src'), { recursive: true });
  await cp(path.join(repoRoot, 'src/validator-config.mjs'), path.join(dir, 'tree/src/validator-config.mjs'));
  await executable(path.join(tree, 'debug/run-validator-node.sh'), '#!/bin/bash\nexit 0\n');
  const services = path.join(dir, 'services.txt');
  await executable(path.join(tree, 'lifecycle/start-services.sh'),
    `#!/bin/bash\necho "$CLUSTER_RUNTIME_ROOT|$PID_DIR|$LOG_DIR|$*" > "${services}"\n`);
  // A JDK whose java reports its own java.home, as start-cluster.sh reads it.
  const jdk = path.join(dir, 'jdk-resolvable');
  await executable(path.join(jdk, 'bin/java'), `#!/bin/bash\necho "    java.home = ${jdk}" >&2\n`);
  await writeFile(path.join(jdk, 'release'), 'JAVA_VERSION="25.0.5.1"\n');
  const root = path.join(dir, 'root');
  await mkdir(path.join(root, 'pids'), { recursive: true });
  await writeFile(path.join(root, 'cluster-keystore.properties'), 'walletAddress=0x00000000000000000000000000000000000000aa\n');
  const port = await freePort();
  const start = (extra, args = []) => new Promise((resolve) => {
    const child = spawn('bash', [path.join(tree, 'lifecycle/start-cluster.sh'), '--no-caffeinate', '--wait-seconds', '0', ...args], {
      env: env({ AERON_CLUSTER_BASE_PORT: '47300', CLUSTER_RUNTIME_ROOT: root, OAK_BLOB_AWS_BUCKET: '', OAK_BLOB_BACKEND: '',
        OAK_VALIDATOR_HTTP_BASE_PORT: String(port), OPS_EDGE_WORKER_DIR: path.join(dir, 'no-edge-worker'), ...extra }),
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (code) => resolve({ code, output }));
  });
  return { jdk, root, services, start };
}

test('start-cluster.sh records the JDK, refuses a bad one, and starts the services under its own runtime root', { timeout: 60_000 }, async () => {
  const { dir, env } = await fixture();
  try {
    const { jdk, root, services, start } = await clusterTree(dir, env);

    const bad = await start({ OAK_JAVA_HOME: path.join(dir, 'missing-jdk') });
    assert.equal(bad.code, 1, bad.output);
    assert.match(bad.output, /OAK_JAVA_HOME has no bin\/java/);
    await assert.rejects(readFile(services), 'nothing was started');
    const legacy = await start({ OAK_JAVA_HOME: jdk, EXTRA_JAVA_OPTS: '-Doak.federation.mode=mock -Doak.gc.binary.grace.ms=1' });
    assert.equal(legacy.code, 1, legacy.output);
    assert.match(legacy.output, /-Doak\.federation\.mode: export OAK_FEDERATION_MODE instead/);
    assert.match(legacy.output, /-Doak\.gc\.binary\.grace\.ms: export OAK_GC_BINARY_GRACE_MS instead/);
    await assert.rejects(readFile(services), 'refused before anything was started');
    const oldJar = path.join(dir, 'old.jar');
    await writeFile(oldJar, 'a jar from before configuration files');
    const unconfigurable = await start({ OAK_JAVA_HOME: jdk, OAK_CONSENSUS_JAR: oldJar });
    assert.equal(unconfigurable.code, 1, unconfigurable.output);
    assert.match(unconfigurable.output, /predates validator configuration files: members would ignore --config/);
    await assert.rejects(readFile(services), 'an old jar is refused before anything was started');

    const good = await start({ OAK_JAVA_HOME: jdk, EXTRA_JAVA_OPTS: '-Doak.gc.backoff=0', OAK_GC_TAIL_INTERVAL_MS: '60000',
      OAK_SHARDING_LOCAL_PREFIXES: '00-7f', OAK_SHARDING_REMOTE_ROUTES: '80-ff=http://127.0.0.1:8190;ab-ff=http://127.0.0.1:8290' });
    assert.equal(good.code, 0, good.output);
    assert.match(good.output, /• Java: 25\.0\.5\.1 /);
    const record = (await readFile(path.join(root, 'pids/cluster-launch.env'), 'utf8')).split('\n');
    assert.ok(record.includes(`OAK_JAVA_HOME=${jdk}`), record.join('\n'));
    assert.ok(record.includes('OAK_CONSENSUS_INGRESS_AUTH=off'), record.join('\n'));
    for (const line of ['EXTRA_JAVA_OPTS=-Doak.gc.backoff=0', 'OAK_GC_TAIL_INTERVAL_MS=60000', 'OAK_GC_FULL_INTERVAL_MS=', 'OAK_SHARDING_LOCAL_PREFIXES=00-7f',
      'OAK_SHARDING_REMOTE_ROUTES=80-ff=http://127.0.0.1:8190;ab-ff=http://127.0.0.1:8290', 'OAK_FEDERATION_ENTERPRISE_ID=']) {
      assert.ok(record.includes(line), `${line} recorded:\n${record.join('\n')}`);
    }
    assert.equal((await readFile(services, 'utf8')).trim(), `${root}|${root}/pids|${root}/logs|--no-caffeinate`,
      'the services watch this runtime root, not ~/oak-chain');
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('start-cluster.sh runs the declared JDK release only, unless OAK_JAVA_ANY=1', { timeout: 60_000 }, async () => {
  const { dir, env } = await fixture();
  try {
    const { root, services, start } = await clusterTree(dir, env);
    const jdk27 = path.join(dir, 'jdk-27-resolvable');
    await executable(path.join(jdk27, 'bin/java'), `#!/bin/bash\necho "    java.home = ${jdk27}" >&2\n`);
    await writeFile(path.join(jdk27, 'release'), 'JAVA_VERSION="27.0.1.1"\n');

    const refused = await start({ OAK_JAVA_HOME: jdk27 });
    assert.equal(refused.code, 1, refused.output);
    assert.match(refused.output, /Members run JDK 25, the release the product's CI tests, not 27/);
    assert.match(refused.output, /OAK_JAVA_ANY=1 runs another JDK for an experiment/);
    await assert.rejects(readFile(services), 'refused before anything was started');

    const experiment = await start({ OAK_JAVA_HOME: jdk27, OAK_JAVA_ANY: '1' });
    assert.equal(experiment.code, 0, experiment.output);
    assert.match(experiment.output, /OAK_JAVA_ANY=1: members run JDK 27, not 25, which CI does not test/);
    const record = await readFile(path.join(root, 'pids/cluster-launch.env'), 'utf8');
    assert.ok(record.includes(`OAK_JAVA_HOME=${jdk27}\n`), 'the experiment\'s JDK is recorded for member restarts');

    const declared = await start({ OAK_JAVA_HOME: jdk27, OAK_JAVA_MAJOR: '27' });
    assert.equal(declared.code, 0, declared.output);
    assert.doesNotMatch(declared.output, /OAK_JAVA_ANY/);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('oak_java_major reads the feature release of a JAVA_VERSION value', () => {
  const result = sourced('for v in 25.0.5.1 27 1.8.0_431 21.0.5 unknown ""; do printf "%s|" "$(oak_java_major "$v")"; done', { PATH: process.env.PATH });
  assert.equal(result.stdout, '25|27|8|21|||', result.stderr);
});

// A jar-shaped zip: the class start-cluster.sh looks for, and a manifest stamped like a --build jar unless revision is null.
function writeJar(file, revision, extra = '') {
  const manifest = revision ? `Manifest-Version: 1.0\r\nOak-Source-Revision: ${revision}\r\nOak-Source-Dirty: false\r\n` : 'Manifest-Version: 1.0\r\n';
  const result = spawnSync('python3', ['-c', `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    z.writestr('META-INF/MANIFEST.MF', sys.argv[2])
    z.writestr('org/apache/jackrabbit/oak/segment/consensus/config/ValidatorConfiguration.class', sys.argv[3])`, file, manifest, extra],
  { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

test('start-cluster.sh runs a read-only copy of the workspace jar, named by its source and content, never the jar itself', { timeout: 60_000 }, async () => {
  const { dir, env } = await fixture();
  try {
    const { jdk, root, start } = await clusterTree(dir, env);
    const workspaceJar = path.join(dir, 'jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar');
    await mkdir(path.dirname(workspaceJar), { recursive: true });
    const revision = 'a'.repeat(40);
    writeJar(workspaceJar, revision, 'build 1');
    // The checkout has moved on since that jar was built: provenance comes from the jar's manifest, not from HEAD.
    git(path.join(dir, 'jackrabbit-oak'), 'init', '-q');
    git(path.join(dir, 'jackrabbit-oak'), 'commit', '-q', '--allow-empty', '-m', 'later');
    const built = await readFile(workspaceJar);
    const sha = createHash('sha256').update(built).digest('hex');

    const first = await start({ OAK_JAVA_HOME: jdk, OAK_CONSENSUS_JAR: '' });
    assert.equal(first.code, 0, first.output);
    const staged = path.join(root, 'jars', `oak-segment-consensus-${revision.slice(0, 10)}-${sha.slice(0, 12)}.jar`);
    const record = (await readFile(path.join(root, 'pids/cluster-launch.env'), 'utf8')).split('\n');
    assert.ok(record.includes(`OAK_CONSENSUS_JAR=${staged}`), record.join('\n'));
    assert.ok(record.includes(`OAK_CONSENSUS_JAR_SHA256=${sha}`), record.join('\n'));
    assert.deepEqual(await readFile(staged), built);
    assert.equal((await stat(staged)).mode & 0o777, 0o444, 'members run a read-only copy');
    assert.equal((await readFile(`${staged}.provenance`, 'utf8')).trim(), `source=${revision} dirtyFiles=0`);

    writeJar(workspaceJar, null, 'build 2, unstamped');
    assert.deepEqual(await readFile(staged), built, 'a later build does not change the jar members were started with');
    const second = await start({ OAK_JAVA_HOME: jdk, OAK_CONSENSUS_JAR: '' });
    assert.equal(second.code, 0, second.output);
    const unstampedSha = createHash('sha256').update(await readFile(workspaceJar)).digest('hex');
    const unstamped = path.join(root, 'jars', `oak-segment-consensus-${unstampedSha.slice(0, 12)}.jar`);
    assert.ok((await readFile(path.join(root, 'pids/cluster-launch.env'), 'utf8')).includes(`OAK_CONSENSUS_JAR=${unstamped}\n`));
    await assert.rejects(readFile(`${unstamped}.provenance`), 'an unstamped jar has no provenance to record');

    writeJar(workspaceJar, 'unrecorded', 'build 3, built outside a git checkout');
    const third = await start({ OAK_JAVA_HOME: jdk, OAK_CONSENSUS_JAR: '' });
    assert.equal(third.code, 0, third.output);
    const unrecordedSha = createHash('sha256').update(await readFile(workspaceJar)).digest('hex');
    const unrecorded = path.join(root, 'jars', `oak-segment-consensus-${unrecordedSha.slice(0, 12)}.jar`);
    assert.ok((await readFile(path.join(root, 'pids/cluster-launch.env'), 'utf8')).includes(`OAK_CONSENSUS_JAR=${unrecorded}\n`));
    await assert.rejects(readFile(`${unrecorded}.provenance`), 'an unrecorded revision is not provenance');
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

// A jackrabbit-oak git checkout at <dir>/jackrabbit-oak (where start-cluster.sh's OAK_ROOT points in clusterTree)
// and a stand-in mvn that "builds" the workspace jar stamped with the -Doak.source.* it was given. With
// STUB_MVN_MOVE=1 it commits to the checkout while it runs, as a pull during a long build would. Returns the HEAD.
const git = (cwd, ...args) => {
  const result = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
async function checkoutWithStubMaven(dir) {
  const checkout = path.join(dir, 'jackrabbit-oak');
  await mkdir(checkout, { recursive: true });
  await writeFile(path.join(checkout, '.gitignore'), 'oak-segment-consensus/target/\n');
  git(checkout, 'init', '-q');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'start');
  await executable(path.join(dir, 'mvn-bin/mvn'), `#!/bin/bash
revision=unrecorded dirty=unknown
for arg in "$@"; do
  case "$arg" in -Doak.source.revision=*) revision="\${arg#*=}" ;; -Doak.source.dirty=*) dirty="\${arg#*=}" ;; esac
done
if [ "\${STUB_MVN_MOVE:-}" = "1" ]; then
  git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false commit -q --allow-empty -m moved
fi
mkdir -p oak-segment-consensus/target
python3 -c 'import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "w") as z:
    z.writestr("META-INF/MANIFEST.MF", "Manifest-Version: 1.0\\r\\nOak-Source-Revision: %s\\r\\nOak-Source-Dirty: %s\\r\\n" % (sys.argv[2], sys.argv[3]))
    z.writestr("org/apache/jackrabbit/oak/segment/consensus/config/ValidatorConfiguration.class", "built")' \\
  oak-segment-consensus/target/oak-segment-consensus.jar "$revision" "$dirty"
`);
  return { checkout, head: git(checkout, 'rev-parse', 'HEAD') };
}

test('start-cluster.sh --build refuses a jar whose checkout changed during the build, and stamps one that did not', { timeout: 60_000 }, async () => {
  const { dir, env } = await fixture();
  try {
    const { jdk, root, services, start } = await clusterTree(dir, env);
    const { checkout, head } = await checkoutWithStubMaven(dir);
    const PATH = `${path.join(dir, 'mvn-bin')}:${env().PATH}`;

    const moved = await start({ OAK_JAVA_HOME: jdk, OAK_CONSENSUS_JAR: '', PATH, STUB_MVN_MOVE: '1' }, ['--build']);
    const after = git(checkout, 'rev-parse', 'HEAD');
    assert.notEqual(after, head);
    assert.equal(moved.code, 1, moved.output);
    assert.ok(moved.output.includes(`jackrabbit-oak changed during the build (${head.slice(0, 10)} → ${after.slice(0, 10)})`), moved.output);
    assert.match(moved.output, /rebuild from a quiet checkout/);
    await assert.rejects(readdir(path.join(root, 'jars')), 'nothing was staged');
    await assert.rejects(readFile(services), 'nothing was started');

    const quiet = await start({ OAK_JAVA_HOME: jdk, OAK_CONSENSUS_JAR: '', PATH }, ['--build']);
    assert.equal(quiet.code, 0, quiet.output);
    const [staged] = (await readdir(path.join(root, 'jars'))).filter((name) => name.endsWith('.jar'));
    assert.match(staged, new RegExp(`^oak-segment-consensus-${after.slice(0, 10)}-[0-9a-f]{12}\\.jar$`));
    assert.equal((await readFile(path.join(root, 'jars', `${staged}.provenance`), 'utf8')).trim(), `source=${after} dirtyFiles=0`);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('start-cluster.sh keeps the launched, previous and recorded staged jars and prunes older ones, never other names', { timeout: 60_000 }, async () => {
  const { dir, env } = await fixture();
  try {
    const { jdk, root, start } = await clusterTree(dir, env);
    const jars = path.join(root, 'jars');
    await mkdir(jars, { recursive: true });
    const name = (n) => `oak-segment-consensus-${String(n).repeat(10)}-${String(n).repeat(12)}.jar`;
    // Staged in order 1..4; 1 is still named by the launch record, 4 is the previous launch.
    for (const n of [1, 2, 3, 4]) {
      await writeFile(path.join(jars, name(n)), `jar ${n}`);
      await writeFile(path.join(jars, `${name(n)}.provenance`), `source=${String(n).repeat(40)} dirtyFiles=0\n`);
      const when = new Date(Date.UTC(2026, 0, n));
      await utimes(path.join(jars, name(n)), when, when);
    }
    const others = ['oak-segment-consensus-abcdef1234.jar', 'oak-segment-consensus-0123456789ab.jar', 'my-build.jar'];
    for (const other of others) await writeFile(path.join(jars, other), 'not staged by this naming');
    await writeFile(path.join(root, 'pids/cluster-launch.env'), `OAK_CONSENSUS_JAR=${path.join(jars, name(1))}\n`);

    const workspaceJar = path.join(dir, 'jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar');
    await mkdir(path.dirname(workspaceJar), { recursive: true });
    writeJar(workspaceJar, 'e'.repeat(40), 'current');
    const sha = createHash('sha256').update(await readFile(workspaceJar)).digest('hex');
    const current = `oak-segment-consensus-${'e'.repeat(10)}-${sha.slice(0, 12)}.jar`;

    const result = await start({ OAK_JAVA_HOME: jdk, OAK_CONSENSUS_JAR: '' });
    assert.equal(result.code, 0, result.output);
    assert.deepEqual((await readdir(jars)).sort(), [current, `${current}.provenance`, name(1), `${name(1)}.provenance`,
      name(4), `${name(4)}.provenance`, ...others].sort());
    assert.match(result.output, new RegExp(`Removed older staged jar ${name(2)}`));
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
