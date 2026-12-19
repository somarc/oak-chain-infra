// What each member of the local mock cluster actually runs, and the cluster's security posture, for the
// mock console. Everything is read from the processes, files and loopback endpoints the cluster already
// exposes; lookups that shell out (lsof, unzip) are cached per pid or per file, so a 2 s poll stays cheap.

import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FILE_SUFFIX, PIDS } from './validator-config.mjs';

/** java binary, jar and --config directory from a `ps -o command=` line of a validator. */
export function parseCommandLine(command) {
  const text = String(command ?? '').trim();
  const words = text.split(/\s+/);
  const after = (flag) => {
    const index = words.indexOf(flag);
    return index >= 0 && words[index + 1] ? words[index + 1] : null;
  };
  return {
    configDir: after('--config'),
    jar: after('-jar'),
    javaBin: words[0] || null,
  };
}

/**
 * The Aeron ingress mode a validator's config directory sets (src/validator-config.mjs writes it): its value, 'off'
 * when the directory sets none (the validator default), null when there is no directory or the file is unreadable.
 */
export async function configuredIngressAuth(configDir, readFileImpl = readFile) {
  if (!configDir) return null;
  let text;
  try {
    text = await readFileImpl(path.join(configDir, `${PIDS.aeron}${FILE_SUFFIX}`), 'utf8');
  } catch (error) {
    return error?.code === 'ENOENT' ? 'off' : null;
  }
  try {
    const value = JSON.parse(text)?.ingressAuth;
    return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : 'off';
  } catch (_error) {
    return null;
  }
}

/** JDK home of an absolute `.../bin/java`, else null. */
export function javaHomeOfBinary(javaBin) {
  if (!javaBin || !path.isAbsolute(javaBin) || path.basename(javaBin) !== 'java') return null;
  return path.dirname(path.dirname(javaBin));
}

/** JAVA_VERSION from HOME/release, or null. */
export async function jdkVersion(home, readFileImpl = readFile) {
  if (!home) return null;
  try {
    const match = /^JAVA_VERSION="?([^"\n]+)"?$/m.exec(await readFileImpl(path.join(home, 'release'), 'utf8'));
    return match ? match[1] : null;
  } catch (_error) {
    return null;
  }
}

/** java.home from `java -XshowSettings:properties -version` output, or null. */
export function parseJavaHome(text) {
  const match = /^\s*java\.home = (.+)$/m.exec(String(text ?? ''));
  return match ? match[1].trim() : null;
}

/** Oak-Source-Revision and Oak-Source-Dirty from a consensus jar's manifest text. */
export function parseManifest(text) {
  // Manifest lines wrap at 72 bytes with a leading space on the continuation.
  const unfolded = String(text ?? '').replace(/\r?\n /g, '');
  const field = (name) => {
    const match = new RegExp(`^${name}: *(.+)$`, 'm').exec(unfolded);
    return match ? match[1].trim() : null;
  };
  return { dirty: field('Oak-Source-Dirty'), revision: field('Oak-Source-Revision') };
}

/** Short label for a jar: its source revision (10 chars, `*` when built dirty), else the file name. */
export function jarLabel(jarPath, manifest) {
  const revision = manifest?.revision;
  if (revision && /^[0-9a-f]{7,40}$/i.test(revision)) {
    return `${revision.slice(0, 10)}${manifest.dirty === 'true' ? '*' : ''}`;
  }
  return jarPath ? path.basename(jarPath) : '—';
}

function run(execFileImpl, file, args) {
  return new Promise((resolve) => {
    execFileImpl(file, args, { maxBuffer: 1 << 20, timeout: 2_000 }, (error, stdout) => {
      resolve(error ? '' : String(stdout ?? ''));
    });
  });
}

const JAVA_RUNTIME_SH = path.resolve(path.dirname(fileURLToPath(import.meta.url)),
  '../modes/mock/validators/lifecycle/lib/java-runtime.sh');

/**
 * { describe, jdkVersionOf, jarLabelOf, defaultJavaHome, javaHomeOnPath }. describe({ pid, command }) -> { jdkHome, jdkVersion, jar,
 * jarLabel, ingressAuth }, the ingress mode read from the member's --config directory. A member launched with a bare
 * `java` is resolved once through lsof; a jar's manifest is read once per path and mtime.
 */
export function createRuntimeDescriber({ execFileImpl = execFile, readFileImpl = readFile, statImpl = stat } = {}) {
  const homeByPid = new Map();
  const versionByHome = new Map();
  const labelByJar = new Map();

  const homeOf = async (pid, javaBin) => {
    const direct = javaHomeOfBinary(javaBin);
    if (direct) return direct;
    if (!homeByPid.has(pid)) {
      const listing = await run(execFileImpl, 'lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn']);
      const binary = listing.split('\n').find((line) => /^n.*\/bin\/java$/.test(line));
      homeByPid.set(pid, binary ? javaHomeOfBinary(binary.slice(1)) : null);
    }
    return homeByPid.get(pid);
  };

  const versionOf = async (home) => {
    if (!home) return null;
    if (!versionByHome.has(home)) versionByHome.set(home, await jdkVersion(home, readFileImpl));
    return versionByHome.get(home);
  };

  const labelOf = async (jar) => {
    if (!jar) return null;
    let key = jar;
    try {
      key = `${jar}@${(await statImpl(jar)).mtimeMs}`;
    } catch (_error) {
      return path.basename(jar);
    }
    if (!labelByJar.has(key)) {
      labelByJar.set(key, jarLabel(jar, parseManifest(await run(execFileImpl, 'unzip', ['-p', jar, 'META-INF/MANIFEST.MF']))));
    }
    return labelByJar.get(key);
  };

  const describe = async ({ pid, command }) => {
    const parsed = parseCommandLine(command);
    const jdkHome = command ? await homeOf(pid, parsed.javaBin) : null;
    return {
      ingressAuth: await configuredIngressAuth(parsed.configDir, readFileImpl),
      jar: parsed.jar,
      jarLabel: await labelOf(parsed.jar),
      jdkHome,
      jdkVersion: await versionOf(jdkHome),
    };
  };
  // The JDK a launcher script would run as bare `java` with this PATH (and JAVA_HOME, which the macOS
  // /usr/bin/java shim honours): asked once per pair, as start-cluster.sh asks it.
  const homeByPath = new Map();
  const javaHomeOnPath = (env = process.env) => {
    const key = `${env.PATH ?? ''}\0${env.JAVA_HOME ?? ''}`;
    if (!homeByPath.has(key)) {
      homeByPath.set(key, new Promise((resolve) => {
        execFileImpl('java', ['-XshowSettings:properties', '-version'], { env, maxBuffer: 1 << 20, timeout: 5_000 },
          (_error, stdout, stderr) => resolve(parseJavaHome(`${stderr ?? ''}\n${stdout ?? ''}`)));
      }));
    }
    return homeByPath.get(key);
  };
  // The JDK start-cluster.sh runs when no OAK_JAVA_HOME is given and one of the declared release is
  // installed: asked of the same shell function, once per OAK_JAVA_MAJOR.
  const homeByMajor = new Map();
  const defaultJavaHome = (env = process.env) => {
    const key = env.OAK_JAVA_MAJOR ?? '';
    if (!homeByMajor.has(key)) {
      homeByMajor.set(key, new Promise((resolve) => {
        execFileImpl('bash', ['-c', 'source "$1" && oak_java_default_home', 'oak', JAVA_RUNTIME_SH], { env, timeout: 5_000 },
          (_error, stdout) => resolve(String(stdout ?? '').trim() || null));
      }));
    }
    return homeByMajor.get(key);
  };
  return { defaultJavaHome, describe, jarLabelOf: labelOf, javaHomeOnPath, jdkVersionOf: versionOf };
}

/** The effective value of one property in a GET /v1/config body (contract config.v1), or null. */
export function configValue(body, pid, id) {
  const attribute = body?.pids?.find((entry) => entry.pid === pid)?.attributes?.find((entry) => entry.id === id);
  return attribute?.value ?? null;
}

/** The member's token, ingress and signature settings from GET /v1/config, or null when it does not answer. */
export async function probeSecurity(fetchImpl, port, token, timeoutMs) {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/v1/config`, {
      headers: token ? { Accept: 'application/json', Authorization: `Bearer ${token}` } : { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) return { status: response.status };
    const body = await response.json();
    return {
      authRequired: configValue(body, PIDS.tokenAuth, 'auth.required'),
      ingressAuth: configValue(body, PIDS.aeron, 'ingressAuth'),
      status: 200,
      tls: configValue(body, PIDS.tls, 'enabled'),
      verifyOnApply: configValue(body, PIDS.nodeRuntime, 'verify.signatures.on.apply'),
    };
  } catch (_error) {
    return null;
  }
}

/** Number of member keys in a pq-trusted-keys.txt, or null when there is no file. */
export async function trustedKeyCount(file, readFileImpl = readFile) {
  try {
    return (await readFileImpl(file, 'utf8')).split('\n')
      .filter((line) => line.trim() && !line.trim().startsWith('#')).length;
  } catch (_error) {
    return null;
  }
}
