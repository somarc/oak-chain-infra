// Pure helpers shared by the observability, idle-quietness and soak scenarios (charter P0-04, P0-05, P8):
// validator log slicing and WARN/ERROR signatures, the known mock Beacon signatures, least-squares slopes
// and placeholder detection. No I/O.
//
// Validator log lines follow logback-validator.xml:
//   2026-01-02 03:04:05.678 WARN  [thread] o.a.j.o.s.c.e.BeaconChainClient validatorPort=8090 store=… - message
// Each start writes "Initializing Oak FileStore..." (GlobalStoreServer.startRuntime) before the Aeron engine
// and its Beacon client exist, so the text after the last such line is the running process's log.

export const BOOT_MARKER = /Initializing Oak FileStore/;

// The Beacon epoch client's own WARN/ERROR lines (BeaconChainClient: "Epoch update failed", "Epoch fetch
// failed", "Epoch went backwards", "Using calculated epoch fallback", "Background polling already
// started") and the provider's endpoints (/epoch/finalized, /epoch/latest on beaconcha.in). In mock mode the
// client uses the local clock (BlockchainConfig.Mode.usesLocalClockEpochs), so none of them is expected;
// the orientation (§6) saw them on every member of an older jar.
export const BEACON_SIGNATURES = Object.freeze([
  'BeaconChainClient', 'BeaconchainDotInProvider', 'Epoch update failed', 'Epoch fetch failed', 'Epoch went backwards',
  'Using calculated epoch fallback', 'Background polling already started', '/epoch/finalized', '/epoch/latest', 'beaconcha.in',
]);

const LINE = /^\S+\s+\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+\[[^\]]*\]\s+(\S+)(?:\s+validatorPort=\S*)?(?:\s+store=\S*)?\s+-\s+(.*)$/;

// The text written since the last start (and whether a start marker was found at all).
export function sinceLastBoot(text) {
  const lines = String(text ?? '').split('\n');
  let last = -1;
  lines.forEach((line, index) => {
    if (BOOT_MARKER.test(line)) last = index;
  });
  return { booted: last >= 0, text: last >= 0 ? lines.slice(last).join('\n') : String(text ?? '') };
}

export function parseLogLine(line) {
  const match = LINE.exec(String(line ?? ''));
  if (match) return { level: match[1], logger: match[2], message: match[3] };
  const level = /\b(WARN|ERROR)\b/.exec(String(line ?? ''))?.[1] ?? null;
  return level ? { level, logger: '?', message: String(line).replace(/^.*?\b(?:WARN|ERROR)\b\s*/, '') } : null;
}

// A WARN/ERROR line reduced to what identifies its cause: level, logger and the message with numbers,
// hex, UUIDs and quoted values replaced, so repeats of one problem share one signature.
export function signatureOf(line) {
  const parsed = parseLogLine(line);
  if (!parsed) return null;
  const message = parsed.message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/0x[0-9a-fA-F]+/g, '0x#')
    .replace(/\b[0-9a-f]{16,}\b/gi, '<hex>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return `${parsed.level} ${parsed.logger} ${message}`;
}

const matchesAny = (text, patterns) => patterns.some((pattern) => (pattern instanceof RegExp ? pattern.test(text) : String(text).includes(pattern)));

// WARN/ERROR lines of a log text, grouped by signature; `allow` (strings or RegExps) moves a line to
// `allowed` (known noise, counted separately), everything else is `unexpected`.
export function scanWarnErrors(text, { allow = [] } = {}) {
  const unexpected = new Map();
  const allowed = new Map();
  let total = 0;
  for (const line of String(text ?? '').split('\n')) {
    const parsed = parseLogLine(line);
    if (!parsed || (parsed.level !== 'WARN' && parsed.level !== 'ERROR')) continue;
    total += 1;
    const signature = signatureOf(line);
    const bucket = matchesAny(line, allow) ? allowed : unexpected;
    const entry = bucket.get(signature) ?? { count: 0, first: line.trim().slice(0, 300), signature };
    entry.count += 1;
    bucket.set(signature, entry);
  }
  return { allowed: [...allowed.values()], total, unexpected: [...unexpected.values()] };
}

export const countMatches = (text, pattern) => String(text ?? '').split('\n').filter((line) => pattern.test(line)).length;

// Least-squares slope of [{ t (ms), v }] in units of v per hour; null with fewer than two points or no time span.
export function slopePerHour(points) {
  const usable = (points ?? []).filter((point) => Number.isFinite(point?.t) && Number.isFinite(point?.v));
  if (usable.length < 2) return null;
  const n = usable.length;
  const meanT = usable.reduce((sum, point) => sum + point.t, 0) / n;
  const meanV = usable.reduce((sum, point) => sum + point.v, 0) / n;
  let num = 0;
  let den = 0;
  for (const point of usable) {
    num += (point.t - meanT) * (point.v - meanV);
    den += (point.t - meanT) ** 2;
  }
  if (den === 0) return null;
  return (num / den) * 3_600_000;
}

// A value that stands for "no value": empty, or a placeholder word or zero hash.
export function isPlaceholder(value) {
  if (value === null || value === undefined) return true;
  return /^\s*(|null|none|unknown|undefined|n\/a|-|0|0x0*)\s*$/i.test(String(value));
}
