// Runtime identity and security posture for the mock console: pure parsers plus the cached describer, with
// stubbed lsof/unzip/fetch. Nothing here starts a process or opens a port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  configValue,
  configuredIngressAuth,
  createRuntimeDescriber,
  jarLabel,
  javaHomeOfBinary,
  jdkVersion,
  parseCommandLine,
  parseJavaHome,
  parseManifest,
  probeSecurity,
  trustedKeyCount,
} from '../src/cluster-runtime.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const AERON_PID = 'org.apache.jackrabbit.oak.segment.consensus.aeron.AeronClusterConfig';
const COMMAND = '/opt/jdk-27/Contents/Home/bin/java --add-opens=java.base/jdk.internal.misc=ALL-UNNAMED '
  + '-Daeron.dir=/root/aeron -jar /jars/oak-segment-consensus-24d4367b7b.jar --port 8090 --store /root/validator-0 --config /root/validator-0/config';

test('command lines give the java binary, jar and config directory', () => {
  assert.deepEqual(parseCommandLine(COMMAND), {
    configDir: '/root/validator-0/config',
    jar: '/jars/oak-segment-consensus-24d4367b7b.jar',
    javaBin: '/opt/jdk-27/Contents/Home/bin/java',
  });
  assert.deepEqual(parseCommandLine('java -jar'), { configDir: null, jar: null, javaBin: 'java' });
  assert.deepEqual(parseCommandLine(null), { configDir: null, jar: null, javaBin: null });
  assert.equal(javaHomeOfBinary('/opt/jdk-27/Contents/Home/bin/java'), '/opt/jdk-27/Contents/Home');
  assert.equal(javaHomeOfBinary('java'), null, 'a bare java says nothing about its JDK');
  assert.equal(javaHomeOfBinary('/usr/bin/javac'), null);
});

test('jdk versions come from the release file and jar labels from the manifest', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'oak-jdk-'));
  try {
    await writeFile(path.join(home, 'release'), 'IMPLEMENTOR="Oracle"\nJAVA_VERSION="27.0.1.1"\n');
    assert.equal(await jdkVersion(home), '27.0.1.1');
    assert.equal(await jdkVersion(path.join(home, 'missing')), null);
    assert.equal(await jdkVersion(null), null);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
  const manifest = parseManifest('Manifest-Version: 1.0\r\nOak-Source-Revision: 24d4367b7bb5c1001b00e86cbe3489\r\n 69cc2b3db8\r\nOak-Source-Dirty: true\r\n');
  assert.deepEqual(manifest, { dirty: 'true', revision: '24d4367b7bb5c1001b00e86cbe348969cc2b3db8' }, 'folded lines are unfolded');
  assert.equal(jarLabel('/x/a.jar', manifest), '24d4367b7b*');
  assert.equal(jarLabel('/x/a.jar', { dirty: 'false', revision: '24d4367b7bb5' }), '24d4367b7b');
  assert.equal(jarLabel('/x/oak-segment-consensus.jar', { dirty: 'unknown', revision: 'unrecorded' }), 'oak-segment-consensus.jar');
  assert.equal(jarLabel(null, null), '—');
});

test('the describer resolves a bare java through lsof once per pid and reads a jar once per mtime', async () => {
  const calls = [];
  let mtimeMs = 1;
  const describer = createRuntimeDescriber({
    execFileImpl: (file, args, _options, callback) => {
      calls.push(file);
      if (file === 'lsof') callback(null, `p${args[2]}\nftxt\nn/opt/jdk-21/Contents/Home/bin/java\nn/usr/lib/dyld\n`);
      else callback(null, 'Oak-Source-Revision: abcdef0123456789\nOak-Source-Dirty: false\n');
    },
    readFileImpl: async (file) => {
      if (file.endsWith('/opt/jdk-21/Contents/Home/release')) return 'JAVA_VERSION="21.0.5"\n';
      if (file.endsWith('/opt/jdk-27/Contents/Home/release')) return 'JAVA_VERSION="27.0.1.1"\n';
      if (file === `/root/validator-0/config/${AERON_PID}.cfg.json`) return '{ "ingressAuth": "ML-DSA-65", "nodeId": 0 }\n';
      throw new Error('ENOENT');
    },
    statImpl: async () => ({ mtimeMs }),
  });

  const bare = { command: 'java -jar /jars/a.jar', pid: 41 };
  assert.deepEqual(await describer.describe(bare), {
    ingressAuth: null, jar: '/jars/a.jar', jarLabel: 'abcdef0123', jdkHome: '/opt/jdk-21/Contents/Home', jdkVersion: '21.0.5',
  });
  await describer.describe(bare);
  assert.deepEqual(calls, ['lsof', 'unzip'], 'second describe of the same pid and jar shells out to nothing');

  mtimeMs = 2;
  await describer.describe(bare);
  assert.deepEqual(calls, ['lsof', 'unzip', 'unzip'], 'a rebuilt jar (new mtime) is read again');

  const pinned = await describer.describe({ command: COMMAND, pid: 42 });
  assert.equal(pinned.jdkVersion, '27.0.1.1');
  assert.equal(pinned.ingressAuth, 'ml-dsa-65', 'the ingress mode comes from the member\'s config directory');
  assert.equal(calls.filter((call) => call === 'lsof').length, 1, 'an absolute java needs no lsof');
  assert.equal(await describer.jdkVersionOf('/opt/jdk-27/Contents/Home'), '27.0.1.1');
  assert.equal(await describer.jarLabelOf(null), null);

  const failing = createRuntimeDescriber({
    execFileImpl: (_file, _args, _options, callback) => callback(new Error('no lsof'), ''),
    readFileImpl: async () => { throw new Error('ENOENT'); },
    statImpl: async () => { throw new Error('ENOENT'); },
  });
  assert.deepEqual(await failing.describe({ command: 'java -jar /gone.jar', pid: 7 }), {
    ingressAuth: null, jar: '/gone.jar', jarLabel: 'gone.jar', jdkHome: null, jdkVersion: null,
  });
});

test('the java on PATH is asked once per PATH and JAVA_HOME, the way start-cluster.sh asks it', async () => {
  assert.equal(parseJavaHome('Property settings:\n    java.class.path = \n    java.home = /opt/jdk-21/Contents/Home\n    java.vendor = x\n'),
    '/opt/jdk-21/Contents/Home');
  assert.equal(parseJavaHome('bash: java: command not found'), null);
  const calls = [];
  const describer = createRuntimeDescriber({
    execFileImpl: (file, args, options, callback) => {
      calls.push([file, args.join(' '), options.env.PATH]);
      callback(null, '', `    java.home = /jdk/${options.env.PATH}\n`);
    },
  });
  assert.equal(await describer.javaHomeOnPath({ PATH: 'a' }), '/jdk/a');
  assert.equal(await describer.javaHomeOnPath({ PATH: 'a' }), '/jdk/a');
  assert.equal(await describer.javaHomeOnPath({ PATH: 'b' }), '/jdk/b');
  assert.deepEqual(calls, [['java', '-XshowSettings:properties -version', 'a'], ['java', '-XshowSettings:properties -version', 'b']]);
  const missing = createRuntimeDescriber({ execFileImpl: (_file, _args, _options, callback) => callback(new Error('ENOENT'), '', '') });
  assert.equal(await missing.javaHomeOnPath({ PATH: '' }), null);
});

test('the default JDK is asked of java-runtime.sh, once per declared release', async () => {
  const calls = [];
  const describer = createRuntimeDescriber({
    execFileImpl: (file, args, options, callback) => {
      calls.push([file, args[1], path.basename(args[3]), options.env.OAK_JAVA_MAJOR]);
      callback(null, options.env.OAK_JAVA_MAJOR === '99' ? '' : `/jdk-${options.env.OAK_JAVA_MAJOR ?? 25}\n`, '');
    },
  });
  assert.equal(await describer.defaultJavaHome({}), '/jdk-25');
  assert.equal(await describer.defaultJavaHome({}), '/jdk-25');
  assert.equal(await describer.defaultJavaHome({ OAK_JAVA_MAJOR: '27' }), '/jdk-27');
  assert.equal(await describer.defaultJavaHome({ OAK_JAVA_MAJOR: '99' }), null, 'none installed: no default');
  assert.deepEqual(calls.map((call) => call[0]), ['bash', 'bash', 'bash']);
  assert.ok(calls.every((call) => call[1] === 'source "$1" && oak_java_default_home' && call[2] === 'java-runtime.sh'));
});

test('security comes from /v1/config with the token; failures are visible, not healthy', async () => {
  // A real config.v1 body (fixtures/v1-config.json), with ingress turned on.
  const body = JSON.parse(await readFile(path.join(repoRoot, 'fixtures/v1-config.json'), 'utf8'));
  body.pids.find((entry) => entry.pid === AERON_PID).attributes.find((attribute) => attribute.id === 'ingressAuth').value = 'ml-dsa-65';
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([url, init.headers.Authorization]);
    if (url.includes(':1/')) return new Response('{}', { status: 401 });
    if (url.includes(':2/')) throw new Error('refused');
    if (url.includes(':3/')) return new Response('{"contractVersion":"config.v1","pids":[]}', { status: 200 });
    return new Response(JSON.stringify(body), { status: 200 });
  };
  assert.deepEqual(await probeSecurity(fetchImpl, 8090, 'secret', 500), {
    authRequired: true, ingressAuth: 'ml-dsa-65', status: 200, tls: false, verifyOnApply: true,
  });
  assert.deepEqual(await probeSecurity(fetchImpl, 1, 'secret', 500), { status: 401 });
  assert.equal(await probeSecurity(fetchImpl, 2, '', 500), null);
  assert.deepEqual(await probeSecurity(fetchImpl, 3, '', 500), {
    authRequired: null, ingressAuth: null, status: 200, tls: null, verifyOnApply: null,
  }, 'a body without the PIDs reports unknown, not a default');
  assert.deepEqual(seen.map(([url, auth]) => [url, auth]), [
    ['http://127.0.0.1:8090/v1/config', 'Bearer secret'],
    ['http://127.0.0.1:1/v1/config', 'Bearer secret'],
    ['http://127.0.0.1:2/v1/config', undefined],
    ['http://127.0.0.1:3/v1/config', undefined],
  ]);
  assert.equal(configValue(body, 'org.apache.jackrabbit.oak.segment.consensus.config.TokenAuthTuningConfig', 'auth.token'), null,
    'a credential reports only whether it is configured');
});

test('the ingress mode a config directory sets: its value, off by default, null when unknown', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-ingress-config-'));
  try {
    assert.equal(await configuredIngressAuth(null), null, 'no --config on the command line');
    assert.equal(await configuredIngressAuth(dir), 'off', 'no Aeron file: the validator default');
    await writeFile(path.join(dir, `${AERON_PID}.cfg.json`), '{ "nodeId": 1 }\n');
    assert.equal(await configuredIngressAuth(dir), 'off');
    await writeFile(path.join(dir, `${AERON_PID}.cfg.json`), '{ "ingressAuth": "ml-dsa-65" }\n');
    assert.equal(await configuredIngressAuth(dir), 'ml-dsa-65');
    await writeFile(path.join(dir, `${AERON_PID}.cfg.json`), '{ broken');
    assert.equal(await configuredIngressAuth(dir), null);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('trusted keys are counted without comments or blank lines', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'oak-trusted-'));
  try {
    const file = path.join(dir, 'pq-trusted-keys.txt');
    await writeFile(file, '# members\nvalidator-0 AAA\n\nvalidator-1 BBB\n  # note\nvalidator-2 CCC\n');
    assert.equal(await trustedKeyCount(file), 3);
    assert.equal(await trustedKeyCount(path.join(dir, 'missing')), null);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
