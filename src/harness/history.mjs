// Offline history checker (charter §9 component 5): a deterministic expected model of a recorded
// write/delete history, checked against the state each member holds afterwards. Pure functions only;
// the ordering scenarios collect the history and the observation, this module judges them.
//
// What the validator guarantees, and so what is required here (oak-segment-consensus README "How it
// works" and docs/OPERATION-LIFECYCLE.md "From queue to commit", "Submission"):
//   - one Aeron log orders every write and delete, and every member applies the same commands in the
//     same log order; COMMITTED means a majority applied and flushed the change;
//   - one effect per proposalId, ever (the replicated /:consensus/proposals index); a delete whose target
//     is already gone still commits and consumes its id;
//   - a write lands at a path the leader derives (legacy: its clock and the id prefix; envelope: signed
//     createdAt and the id prefix), so distinct proposals never share a path.
// From the first two follows real-time precedence: an operation whose COMMITTED was observed before
// another was invoked is already in the log, so it comes first. The final state must therefore be
// the result of some serial order of the committed operations that respects real-time precedence
// (charter §7: "if A completes before B begins, later reads cannot omit A unless a committed ordered
// delete removes it"). That, exactly-once effects, no effect of refused or REJECTED operations, no
// path collisions and identical members are required.
//
// Not documented, so diagnostic only: per-client (per-wallet) program order of operations that were in
// flight at the same time, and order evidence from appliedAt (the Aeron command timestamp: cluster
// time, non-decreasing in log order, equal within one packed batch).
//
// History entry (one per proposal):
//   { id, client, wallet, kind: 'write'|'delete', path, values, invokedAt, returnedAt, accepted,
//     outcome: 'COMMITTED'|'REJECTED'|'FAILED'|'UNKNOWN', appliedAt?, label? }
//   path: a write's storagePath (null when it was never accepted), a delete's contentPath;
//   values: the properties a committed write must hold; invokedAt/returnedAt: one monotonic clock (ms),
//   returnedAt being when the terminal outcome was observed; accepted=false means refused at ingress.
// Observation: { scopes: [parent paths], members: [{ id, complete, errors, nodes: { path: properties } }] }
//   nodes holds every node found under the scopes on that member (the harness's disposable namespaces).

export const VERDICT = Object.freeze({ FAIL: 'FAIL', PASS: 'PASS', UNKNOWN: 'UNKNOWN' });

export const CHECKS = Object.freeze({
  'terminal': { kind: 'required', title: 'every accepted proposal has one terminal outcome' },
  'collisions': { kind: 'required', title: 'distinct proposals never share a path' },
  'committed-once': { kind: 'required', title: 'every committed write has exactly one effect, at its path, with its values' },
  'rejected-no-effect': { kind: 'required', title: 'no refused or REJECTED proposal has an effect' },
  'unexplained': { kind: 'required', title: 'every node in the namespaces belongs to a proposal of the history' },
  'model': { kind: 'required', title: 'final state is admitted by a serial order of committed operations respecting real-time precedence' },
  'members-agree': { kind: 'required', title: 'every member holds identical nodes in the namespaces' },
  'real-time-order': { kind: 'diagnostic', title: 'appliedAt never contradicts real-time precedence' },
  'program-order': { kind: 'diagnostic', title: 'appliedAt follows each client\'s invocation order' },
  'applied-order-state': { kind: 'diagnostic', title: 'final state matches the appliedAt order where it is strict' },
});

const COMMITTED = 'COMMITTED';
const lower = (value) => String(value ?? '').toLowerCase();
const prefixOf = (id) => lower(id).slice(2, 10);
const nameOf = (nodePath) => String(nodePath).slice(String(nodePath).lastIndexOf('/') + 1);
const canonical = (props) => JSON.stringify(props ? Object.fromEntries(Object.entries(props).sort(([a], [b]) => a.localeCompare(b))) : null);
const covers = (target, nodePath) => nodePath === target || nodePath.startsWith(`${target}/`);

export const isCommitted = (op) => op.accepted !== false && op.outcome === COMMITTED;
// Refused at ingress, or REJECTED by the queue: the validator promises no mutation.
export const isNoEffect = (op) => op.accepted === false || op.outcome === 'REJECTED';
// FAILED after the command reached the log (durability) and UNKNOWN may or may not have applied.
export const isAmbiguous = (op) => !isCommitted(op) && !isNoEffect(op);

// A finished before B began: A's terminal outcome was observed before B was invoked.
export function precedes(a, b) {
  return typeof a.returnedAt === 'number' && typeof b.invokedAt === 'number' && a.returnedAt < b.invokedAt;
}

// Which node on a member carries a proposal's effect: its oak:proposalId, or (without one) a name
// ending in the id prefix, as the validator names write nodes.
function attributedTo(op, nodePath, props) {
  const stored = props?.['oak:proposalId'];
  if (stored !== undefined && stored !== null && stored !== '') return lower(stored) === lower(op.id);
  return nameOf(nodePath).endsWith(`-${prefixOf(op.id)}`);
}

function sameValue(name, expected, observed) {
  if (name === 'oak:proposalId') return lower(expected) === lower(observed);
  return JSON.stringify(expected) === JSON.stringify(observed);
}

// The expected model: for every path a write targeted, which final states a serial order of the
// committed operations, respecting real-time precedence, admits. Ambiguous operations may be in the
// order or not. Returns { [path]: { allowed: ['present'|'absent'], candidates: [write ids that may be
// last], writes, deletes } }.
export function buildModel(ops) {
  const writes = ops.filter((op) => op.kind === 'write' && op.path && !isNoEffect(op));
  const deletes = ops.filter((op) => op.kind === 'delete' && op.path && !isNoEffect(op));
  const model = {};
  for (const nodePath of [...new Set(writes.map((op) => op.path))].sort()) {
    const here = writes.filter((op) => op.path === nodePath);
    const touching = deletes.filter((op) => covers(op.path, nodePath));
    const candidates = [];
    for (const write of here) {
      // `write` can be last iff no committed delete (nor committed write) is forced after it.
      const forcedAfter = [...touching, ...here.filter((other) => other !== write)]
        .filter((other) => isCommitted(other) && precedes(write, other));
      if (forcedAfter.length === 0) candidates.push(write.id);
    }
    // Absent: no write takes effect at the end. Every committed write must then be followed by some
    // delete (committed or ambiguous) that is not forced before it.
    const committedWrites = here.filter(isCommitted);
    const absentPossible = committedWrites.every((write) => touching.some((del) => !precedes(del, write)));
    const allowed = [];
    if (candidates.length > 0) allowed.push('present');
    if (absentPossible) allowed.push('absent');
    model[nodePath] = { allowed, candidates, deletes: touching.map((op) => op.id), writes: here.map((op) => op.id) };
  }
  return model;
}

function describe(op) {
  if (!op) return null;
  return {
    accepted: op.accepted !== false, appliedAt: op.appliedAt ?? null, client: op.client ?? null, id: op.id, invokedAt: op.invokedAt ?? null,
    kind: op.kind, label: op.label ?? null, outcome: op.outcome ?? null, path: op.path ?? null, returnedAt: op.returnedAt ?? null,
  };
}

function statusFrom(counterexamples, unknown) {
  if (counterexamples.length > 0) return VERDICT.FAIL;
  return unknown ? VERDICT.UNKNOWN : VERDICT.PASS;
}

// Judge a history against an observation. Returns { verdict, checks, counterexamples, model, stats }.
export function checkHistory({ observation, ops }) {
  const members = observation?.members ?? [];
  const incomplete = members.length === 0 || members.some((member) => !member.complete);
  const byId = new Map(ops.map((op) => [lower(op.id), op]));
  const checks = {};
  const record = (name, counterexamples, { summary, unknown = false } = {}) => {
    checks[name] = { ...CHECKS[name], counterexamples, status: statusFrom(counterexamples, unknown), summary };
  };

  // terminal: one entry per proposal, every accepted one terminal.
  const seen = new Map();
  const terminal = [];
  for (const op of ops) {
    const key = lower(op.id);
    if (seen.has(key)) terminal.push({ detail: 'the same proposalId appears twice in the history', ops: [describe(seen.get(key)), describe(op)], type: 'duplicate-proposal-in-history' });
    seen.set(key, op);
  }
  const unknownOutcomes = ops.filter((op) => op.accepted !== false && (!op.outcome || op.outcome === 'UNKNOWN'));
  record('terminal', terminal, {
    summary: `${ops.length} proposals; ${['COMMITTED', 'REJECTED', 'FAILED', 'UNKNOWN'].map((o) => `${o}=${ops.filter((op) => op.accepted !== false && (op.outcome ?? 'UNKNOWN') === o).length}`).join(' ')}; refused=${ops.filter((op) => op.accepted === false).length}`,
    unknown: unknownOutcomes.length > 0,
  });
  if (unknownOutcomes.length > 0) checks.terminal.unknownOps = unknownOutcomes.map(describe);

  // collisions: two proposals that may have taken effect reported the same path.
  const collisions = [];
  const writesByPath = new Map();
  for (const op of ops.filter((entry) => entry.kind === 'write' && entry.path && !isNoEffect(entry))) {
    if (!writesByPath.has(op.path)) writesByPath.set(op.path, []);
    writesByPath.get(op.path).push(op);
  }
  for (const [nodePath, here] of writesByPath) {
    if (here.length > 1) collisions.push({ detail: `${here.length} distinct proposals were given the same path`, ops: here.map(describe), path: nodePath, type: 'path-collision' });
  }
  record('collisions', collisions, { summary: `${writesByPath.size} write paths, ${collisions.length} shared` });

  const model = buildModel(ops);
  const committedWrites = ops.filter((op) => op.kind === 'write' && isCommitted(op));
  const noEffectWrites = ops.filter((op) => op.kind === 'write' && isNoEffect(op));

  // Per member: effects, values, unexplained nodes, model.
  const once = [];
  const rejected = [];
  const unexplained = [];
  const modelViolations = [];
  for (const member of members) {
    const nodes = Object.entries(member.nodes ?? {});
    const owners = new Map();
    for (const op of committedWrites) {
      const found = nodes.filter(([nodePath, props]) => attributedTo(op, nodePath, props)).map(([nodePath]) => nodePath);
      for (const nodePath of found) owners.set(nodePath, op);
      if (found.length > 1) once.push({ detail: `${found.length} nodes carry this proposal`, member: member.id, ops: [describe(op)], paths: found, type: 'duplicate-effect' });
      const elsewhere = found.filter((nodePath) => nodePath !== op.path);
      if (elsewhere.length > 0 && found.length === 1) once.push({ detail: `effect at ${elsewhere[0]}, not at the reported path`, member: member.id, ops: [describe(op)], path: op.path, type: 'misplaced-effect' });
      const props = member.nodes?.[op.path];
      if (props && attributedTo(op, op.path, props) && op.values) {
        const wrong = Object.entries(op.values).filter(([name, value]) => !sameValue(name, value, props[name]))
          .map(([name, value]) => ({ expected: value, name, observed: props[name] ?? null }));
        if (wrong.length > 0) once.push({ detail: wrong, member: member.id, ops: [describe(op)], path: op.path, type: 'value-mismatch' });
      }
    }
    for (const op of noEffectWrites) {
      const found = nodes.filter(([nodePath, props]) => attributedTo(op, nodePath, props)).map(([nodePath]) => nodePath);
      for (const nodePath of found) owners.set(nodePath, op);
      if (found.length > 0) rejected.push({ detail: `${op.accepted === false ? 'refused' : 'REJECTED'} write left ${found.length} node(s)`, member: member.id, ops: [describe(op)], paths: found, type: 'effect-of-rejected' });
    }
    for (const [nodePath, props] of nodes) {
      if (owners.has(nodePath)) continue;
      const owner = ops.find((op) => op.kind === 'write' && attributedTo(op, nodePath, props));
      if (owner) continue; // an ambiguous write: allowed either way
      unexplained.push({ detail: `oak:proposalId ${props?.['oak:proposalId'] ?? '(none)'} is not in the history`, member: member.id, path: nodePath, type: 'unexplained-node' });
    }
    for (const [nodePath, entry] of Object.entries(model)) {
      const props = member.nodes?.[nodePath];
      const present = props !== undefined && props !== null;
      const involved = [...entry.writes, ...entry.deletes].map((id) => describe(byId.get(lower(id))));
      const refusedDeletes = ops.filter((op) => op.kind === 'delete' && isNoEffect(op) && op.path && covers(op.path, nodePath)).map(describe);
      if (present && !entry.allowed.includes('present')) {
        modelViolations.push({ detail: 'present, but every admitted serial order ends with a delete of it', member: member.id, ops: involved, path: nodePath, type: 'deleted-present' });
      } else if (!present && !entry.allowed.includes('absent')) {
        modelViolations.push({
          detail: `absent, but no committed delete can follow its write${refusedDeletes.length ? ` (${refusedDeletes.length} refused/REJECTED delete(s) target it)` : ''}`,
          member: member.id, ops: [...involved, ...refusedDeletes], path: nodePath, type: 'lost-write',
        });
      } else if (present) {
        const holder = entry.candidates.find((id) => attributedTo({ id }, nodePath, props));
        if (!holder) modelViolations.push({ detail: `holds ${props['oak:proposalId'] ?? '(no id)'}, not a write that may be last`, member: member.id, ops: involved, path: nodePath, type: 'overwritten' });
      }
    }
  }
  const unknownMembers = incomplete;
  record('committed-once', once, { summary: `${committedWrites.length} committed writes on ${members.length} members`, unknown: unknownMembers });
  record('rejected-no-effect', rejected, { summary: `${noEffectWrites.length} refused/REJECTED writes, ${ops.filter((op) => op.kind === 'delete' && isNoEffect(op)).length} deletes (their targets are judged by the model)`, unknown: unknownMembers });
  record('unexplained', unexplained, { summary: `${members.map((member) => `${member.id}:${Object.keys(member.nodes ?? {}).length}`).join(' ')} nodes`, unknown: unknownMembers });
  record('model', modelViolations, {
    summary: `${Object.keys(model).length} paths; must be present ${Object.values(model).filter((m) => m.allowed.join() === 'present').length}, must be absent ${Object.values(model).filter((m) => m.allowed.join() === 'absent').length}, either ${Object.values(model).filter((m) => m.allowed.length === 2).length}`,
    unknown: unknownMembers,
  });

  // members-agree: identical node maps (strict: every property, including timestamps).
  const agree = [];
  const complete = members.filter((member) => member.complete);
  if (complete.length > 1) {
    const reference = complete[0];
    const allPaths = [...new Set(complete.flatMap((member) => Object.keys(member.nodes ?? {})))].sort();
    for (const nodePath of allPaths) {
      const values = Object.fromEntries(complete.map((member) => [member.id, member.nodes?.[nodePath] ?? null]));
      const distinct = new Set(Object.values(values).map(canonical));
      if (distinct.size > 1) {
        const differing = Object.entries(values).filter(([, value]) => canonical(value) !== canonical(values[reference.id])).map(([id]) => id);
        agree.push({ detail: `differs from member ${reference.id} on ${differing.join(',')}`, path: nodePath, type: 'divergent-members', values });
      }
    }
  }
  record('members-agree', agree, { summary: `${complete.length}/${members.length} members observed completely`, unknown: incomplete });

  // Order diagnostics from appliedAt.
  const committed = ops.filter(isCommitted);
  const timed = committed.filter((op) => typeof op.appliedAt === 'number');
  let pairs = 0;
  let ties = 0;
  const realTime = [];
  for (const a of timed) {
    for (const b of timed) {
      if (a === b || !precedes(a, b)) continue;
      pairs += 1;
      if (a.appliedAt > b.appliedAt) realTime.push({ detail: `${a.id.slice(0, 10)} finished before ${b.id.slice(0, 10)} began, yet was applied later (${a.appliedAt} > ${b.appliedAt})`, ops: [describe(a), describe(b)], type: 'order-violation' });
      else if (a.appliedAt === b.appliedAt) ties += 1;
    }
  }
  record('real-time-order', realTime, { summary: `${pairs} real-time ordered pairs with appliedAt, ${ties} tied; ${committed.length - timed.length} committed without appliedAt`, unknown: timed.length < committed.length });

  const program = [];
  let programPairs = 0;
  let overlapping = 0;
  const clients = [...new Set(committed.map((op) => op.client ?? '?'))];
  for (const client of clients) {
    const mine = timed.filter((op) => (op.client ?? '?') === client).sort((x, y) => x.invokedAt - y.invokedAt);
    for (let index = 1; index < mine.length; index += 1) {
      const a = mine[index - 1];
      const b = mine[index];
      programPairs += 1;
      if (!precedes(a, b)) overlapping += 1;
      if (a.appliedAt > b.appliedAt) program.push({ client, detail: `${precedes(a, b) ? 'sequential' : 'overlapping'} ops applied out of invocation order`, ops: [describe(a), describe(b)], type: 'program-order-inversion' });
    }
  }
  record('program-order', program, { summary: `${programPairs} consecutive pairs across ${clients.length} client(s), ${overlapping} overlapping in time (no documented order for those)`, unknown: timed.length < committed.length });

  const appliedState = [];
  let strictPaths = 0;
  for (const [nodePath, entry] of Object.entries(model)) {
    const writes = entry.writes.map((id) => byId.get(lower(id))).filter(isCommitted);
    const dels = entry.deletes.map((id) => byId.get(lower(id))).filter(isCommitted);
    if (writes.length !== 1 || [...writes, ...dels].some((op) => typeof op.appliedAt !== 'number')) continue;
    if (dels.some((del) => del.appliedAt === writes[0].appliedAt)) continue;
    strictPaths += 1;
    const expectPresent = dels.every((del) => del.appliedAt < writes[0].appliedAt);
    for (const member of complete) {
      const present = Boolean(member.nodes?.[nodePath]);
      if (present !== expectPresent) appliedState.push({ detail: `appliedAt order implies ${expectPresent ? 'present' : 'absent'}`, member: member.id, ops: [...writes, ...dels].map(describe), path: nodePath, type: 'applied-order-state-mismatch' });
    }
  }
  record('applied-order-state', appliedState, { summary: `${strictPaths} paths with a strict appliedAt order` });

  const required = Object.entries(checks).filter(([, check]) => check.kind === 'required');
  const verdict = required.some(([, check]) => check.status === VERDICT.FAIL) ? VERDICT.FAIL
    : (required.some(([, check]) => check.status === VERDICT.UNKNOWN) ? VERDICT.UNKNOWN : VERDICT.PASS);
  const counterexamples = Object.entries(checks).flatMap(([name, check]) => check.counterexamples.map((example) => ({ check: name, kind: check.kind, ...example })));
  return {
    checks,
    counterexamples,
    model,
    stats: {
      committed: committed.length, members: members.length, operations: ops.length, paths: Object.keys(model).length, withAppliedAt: timed.length,
    },
    verdict,
  };
}

// Markdown report: verdict, one row per check, then every counterexample with the operations involved.
export function renderHistoryReport(result, { title = 'History check' } = {}) {
  const md = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
  const lines = [
    `# ${title}: ${result.verdict}`,
    '',
    `${result.stats.operations} proposals (${result.stats.committed} committed, ${result.stats.withAppliedAt} with appliedAt), ${result.stats.paths} write paths, ${result.stats.members} members.`,
    '',
    '| Check | Kind | Status | Summary |',
    '|---|---|---|---|',
    ...Object.entries(result.checks).map(([name, check]) => `| \`${name}\`: ${md(check.title)} | ${check.kind} | **${check.status}** | ${md(check.summary)} |`),
  ];
  if (result.checks.terminal?.unknownOps?.length) {
    lines.push('', '## Proposals without a terminal outcome', '', ...result.checks.terminal.unknownOps.map((op) => `- \`${op.id}\` ${op.kind} ${op.path ?? ''}`));
  }
  if (result.counterexamples.length > 0) {
    lines.push('', '## Counterexamples', '');
    for (const example of result.counterexamples.slice(0, 50)) {
      const where = [example.member !== undefined ? `member ${example.member}` : null, example.client ? `client ${example.client}` : null, example.path ?? (example.paths ? example.paths.join(', ') : null)].filter(Boolean).join(', ');
      lines.push(`- **${example.type}** (${example.check}, ${example.kind})${where ? ` at ${where}` : ''}: ${md(typeof example.detail === 'string' ? example.detail : JSON.stringify(example.detail))}`);
      for (const op of example.ops ?? []) {
        if (!op) continue;
        lines.push(`  - ${op.kind} \`${String(op.id).slice(0, 18)}…\`${op.label ? ` (${op.label})` : ''} client ${op.client ?? '?'}: ${op.accepted ? op.outcome : 'refused'}, invoked ${op.invokedAt}, returned ${op.returnedAt}, appliedAt ${op.appliedAt ?? '?'}, path ${op.path ?? '-'}`);
      }
    }
    if (result.counterexamples.length > 50) lines.push(`- … ${result.counterexamples.length - 50} more in the JSON`);
  }
  return `${lines.join('\n')}\n`;
}
