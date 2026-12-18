// Operation client (charter §2.3): unique 32-byte proposal IDs, one ledger row per attempt,
// and terminal reconciliation. HTTP 202 means accepted, not committed. Every accepted
// operation must end COMMITTED, REJECTED or FAILED; anything else is UNKNOWN.
//
// Operation status lives only on the leader (/v1/ops/operations/{id}; followers 404), so
// reconciliation re-discovers the leader on every poll. If leadership moves before the
// outcome is observed, the operation stays UNKNOWN — the harness never guesses.

import { performance } from 'node:perf_hooks';

import {
  buildDelete, buildEnvelopeDelete, buildEnvelopeWrite, buildWrite, newProposalId as newTxProposalId, parseEnvelopeDomain, testKey,
} from '../tx.mjs';
import { findLeader } from './observe.mjs';

export const OUTCOME = Object.freeze({
  COMMITTED: 'COMMITTED',
  FAILED: 'FAILED',
  REJECTED: 'REJECTED',
  UNKNOWN: 'UNKNOWN',
});

export const newProposalId = newTxProposalId;

// Deterministic test signer per run seed. Every harness transaction is signed by a key we
// hold, as the runtime contract requires (modes/mock/TRANSACTION-CONTRACT.md).
export function harnessSigner(seed) {
  return testKey(`harness/${seed}`);
}

// How harness writes and deletes are signed. `legacy` is EIP-191 over message / contentPath with a
// client-chosen proposalId; `envelope` is the EIP-712 admission envelope (proposalId = digest).
// Default legacy until the validator change is merged; opt in with --envelope or OAK_TX_ENVELOPE=1.
export const SIGNING = Object.freeze({ ENVELOPE: 'envelope', LEGACY: 'legacy' });

export function signingMode({ env = process.env, options = {} } = {}) {
  const truthy = (value) => value === true || /^(1|true|yes|on)$/i.test(String(value ?? '').trim());
  if (options.envelope !== undefined) return truthy(options.envelope) ? SIGNING.ENVELOPE : SIGNING.LEGACY;
  return truthy(env.OAK_TX_ENVELOPE) ? SIGNING.ENVELOPE : SIGNING.LEGACY;
}

// The cluster's EIP-712 domain from GET /v1/blockchain/config (token-authenticated through `http`),
// asked of the leader first, then any member; fetched once per run. Throws when no member
// publishes one: a validator without signed admission cannot take envelopes.
const domains = new WeakMap();
export function envelopeDomain(http, target, run) {
  if (!domains.has(run)) {
    const pending = (async () => {
      const leader = await findLeader(http, target);
      const urls = [...new Set([leader?.url, ...target.nodes.map((node) => node.url)].filter(Boolean))];
      const answers = [];
      for (const url of urls) {
        const response = await http.request(`${url}/v1/blockchain/config`);
        answers.push(`${url} http ${response.status}`);
        const domain = response.status === 200 ? parseEnvelopeDomain(response.json) : null;
        if (domain) {
          await run.event('envelope.domain', { domain, from: url });
          return domain;
        }
      }
      throw new Error(`no member publishes envelopeDomain on /v1/blockchain/config (${answers.join('; ')})`);
    })();
    pending.catch(() => domains.delete(run));
    domains.set(run, pending);
  }
  return domains.get(run);
}

// Map the ops.v1 lifecycle to charter outcomes. Returns null while still in flight.
export function classifyOperation(status) {
  if (!status) return null;
  switch (status.state) {
    case 'COMMITTED':
      return { outcome: OUTCOME.COMMITTED, reason: null };
    case 'FAILED':
      return status.sourceState === 'REJECTED'
        ? { outcome: OUTCOME.REJECTED, reason: status.rejectionReason ?? 'rejected without reason' }
        : { outcome: OUTCOME.FAILED, reason: status.durabilityError ?? status.rejectionReason ?? 'operation failed' };
    case 'TIMED_OUT':
      return { outcome: OUTCOME.FAILED, reason: status.rejectionReason ?? 'timed out' };
    case 'ABORTED':
      return { outcome: OUTCOME.FAILED, reason: status.rejectionReason ?? 'aborted' };
    default:
      return null;
  }
}

function truncate(text, max = 2_000) {
  const value = String(text ?? '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

// One POST to the leader (or `leaderUrl` when the caller already resolved it, so a burst can
// leave back to back), recorded as one ledger row.
// `file` ({bytes, filename, mimeType}) is sent as the multipart `file` part.
async function submitSigned(http, target, run, { endpoint, file = null, form, kind, leaderUrl, record }) {
  const leader = leaderUrl ? { url: leaderUrl } : await findLeader(http, target);
  const base = leader?.url ?? target.nodes[0].url;
  const invokedAt = new Date().toISOString();
  const started = performance.now();
  const response = await http.request(`${base}${endpoint}`, { file, form, method: 'POST', timeout: 30_000 });
  const row = {
    body: truncate(response.text),
    errorCode: response.json?.code ?? response.json?.error?.code ?? response.json?.errorCode ?? null,
    error: response.error,
    hops: response.hops,
    httpStatus: response.status,
    invokedAt,
    kind,
    latencyMs: Math.round(performance.now() - started),
    leaderAtSubmit: leader?.url ?? null,
    operationId: response.json?.operationId ?? null,
    proposalId: form.proposalId,
    signature: form.signature,
    signing: form.envelopeVersion ? `envelope-v${form.envelopeVersion}` : SIGNING.LEGACY,
    wallet: form.walletAddress,
    ...(file ? { upload: { filename: file.filename ?? null, mimeType: file.mimeType ?? null, size: file.bytes?.length ?? null } } : {}),
    ...record,
    storagePath: response.json?.storagePath ?? record.storagePath ?? null,
  };
  await run.appendLedger(row);
  // The signed form travels with the returned row (not the ledger, which already holds the
  // signature) so a scenario can resend the identical proposal: resubmit() below.
  return { ...row, endpoint, file, form };
}

// Submit a form the caller built (and possibly broke on purpose, F1-04): no registration, one ledger row.
export function submitForm(http, target, run, { endpoint, file, form, kind, leaderUrl, record = {} }) {
  return submitSigned(http, target, run, { endpoint, file, form, kind, leaderUrl, record });
}

const usesEnvelope = (target, signing) => (signing ?? target.signing) === SIGNING.ENVELOPE;

// Envelope mode: proposalId is the envelope digest, so a caller's proposalId is ignored.
export async function submitWrite(http, target, run, { contentType = 'page', leaderUrl, message, organization, proposalId = newProposalId(), signer, signing }) {
  await ensureRegistered(http, target, run, signer);
  const form = usesEnvelope(target, signing)
    ? buildEnvelopeWrite({ contentType, domain: await envelopeDomain(http, target, run), key: signer.privateKey, message, organization })
    : buildWrite({ contentType, key: signer.privateKey, message, organization, proposalId });
  return submitSigned(http, target, run, { endpoint: '/v1/propose-write', form, kind: 'write', leaderUrl, record: { message, organization } });
}

// A signed write form, and its binary as the multipart `file` part, without registering anywhere:
// scenarios that control registration themselves (S3 registration after failover) or send a binary
// (F1-06) build the form here and send it with submitForm. Envelope writes sign the binary's SHA-256,
// size and mimeType; a legacy write signs only the message.
export async function signedWriteForm(http, target, run, {
  binary = null, contentType = 'page', message, mimeType = 'application/octet-stream', organization, proposalId = newProposalId(), signer, signing,
}) {
  const bytes = binary ? Buffer.from(binary) : null;
  const form = usesEnvelope(target, signing)
    ? buildEnvelopeWrite({
      binary: bytes ?? undefined, contentType, domain: await envelopeDomain(http, target, run), key: signer.privateKey, message, mimeType: bytes ? mimeType : undefined, organization,
    })
    : buildWrite({ contentType, key: signer.privateKey, message, organization, proposalId });
  const file = bytes ? { bytes, filename: `harness-${bytes.length}.bin`, mimeType } : null;
  return { file, form };
}

export async function signedDeleteForm(http, target, run, { contentPath, proposalId = newProposalId(), signer, signing }) {
  return usesEnvelope(target, signing)
    ? buildEnvelopeDelete({ contentPath, domain: await envelopeDomain(http, target, run), key: signer.privateKey })
    : buildDelete({ contentPath, key: signer.privateKey, proposalId });
}

// Deletes sign contentPath (legacy) or an OakDelete envelope; like writes they need a registered wallet.
export async function submitDelete(http, target, run, { contentPath, leaderUrl, proposalId = newProposalId(), signer, signing }) {
  await ensureRegistered(http, target, run, signer);
  const form = usesEnvelope(target, signing)
    ? buildEnvelopeDelete({ contentPath, domain: await envelopeDomain(http, target, run), key: signer.privateKey })
    : buildDelete({ contentPath, key: signer.privateKey, proposalId });
  return submitSigned(http, target, run, { endpoint: '/v1/propose-delete', form, kind: 'delete', leaderUrl, record: { storagePath: contentPath } });
}

// Resend a proposal byte for byte (same proposalId, same signature) — charter F1-05/D5-05:
// a proposal must have one logical effect however often it arrives. The ledger row records it
// as a retry of the original attempt.
export async function resubmit(http, target, run, original, { leaderUrl } = {}) {
  if (!original?.form || !original.endpoint) throw new Error('resubmit needs a row returned by submitWrite/submitDelete');
  const record = original.kind === 'delete'
    ? { retryOf: original.proposalId, storagePath: original.storagePath }
    : { message: original.message, organization: original.organization, retryOf: original.proposalId };
  const row = await submitSigned(http, target, run, { endpoint: original.endpoint, file: original.file, form: original.form, kind: original.kind, leaderUrl, record });
  // A retried write answers with the path its own (new) contentId would get; keep both.
  return { ...row, originalStoragePath: original.storagePath };
}

// The runtime reads no signature on registration (RegistrationHandler); it maps clientId to
// wallet and answers 409 if a clientId returns with another wallet, so the id names the wallet.
// Every mode refuses a write or delete from an unregistered wallet, and a registration is kept only
// by the validator that received it, so the wallet is registered on every member: a later leader
// then already knows it. One ledger row per member; the leader's row is returned.
export async function registerWallet(http, target, run, signer) {
  const rows = await Promise.all(target.nodes.map((node) => registerOn(http, node.url, run, signer)));
  const leader = await findLeader(http, target);
  return rows.find((row) => row.url === leader?.url) ?? rows[0];
}

// Register the signer on one member only (S3 registration after failover: a registration is kept
// only by the validator that received it). One ledger row.
export function registerOnMember(http, url, run, signer) {
  return registerOn(http, url, run, signer);
}

async function registerOn(http, base, run, signer) {
  const clientId = `harness-${signer.address.slice(2, 10)}`;
  const response = await http.request(`${base}/v1/register-client`, {
    form: { clientId, clientUrl: `http://${clientId}.local`, walletAddress: signer.address }, method: 'POST', timeout: 5_000,
  });
  const row = { body: truncate(response.text), clientId, error: response.error, httpStatus: response.status, kind: 'register', url: base, wallet: signer.address };
  await run.appendLedger(row);
  if (row.httpStatus >= 200 && row.httpStatus < 300) registeredMembers(run, signer).add(base);
  return row;
}

// Members that confirmed a signer's registration in this run.
const registrations = new WeakMap();
function registeredMembers(run, signer) {
  if (!registrations.has(run)) registrations.set(run, new Map());
  const byWallet = registrations.get(run);
  if (!byWallet.has(signer.address)) byWallet.set(signer.address, new Set());
  return byWallet.get(signer.address);
}

// Registers the signer on every member that has not confirmed it yet in this run (a member that
// was down is tried again on the next submission).
async function ensureRegistered(http, target, run, signer) {
  const done = registeredMembers(run, signer);
  await Promise.all(target.nodes.filter((node) => !done.has(node.url)).map((node) => registerOn(http, node.url, run, signer)));
}

export async function fetchOperation(http, target, operationId, leaderHint = null) {
  const leader = await findLeader(http, target, leaderHint);
  if (!leader) return { leader: null, node: null, response: null };
  const response = await http.request(`${leader.url}/v1/ops/operations/${encodeURIComponent(operationId)}`);
  return { leader: leader.url, node: leader, response };
}

export async function reconcile(http, target, run, operationId, { deadlineMs = 90_000, intervalMs = 1_000, leaderHint = null, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  const started = Date.now();
  let lastState = null;
  let last = { leader: null, status: null };
  let leaderNode = leaderHint;
  while (Date.now() - started <= deadlineMs) {
    const { leader, node, response } = await fetchOperation(http, target, operationId, leaderNode);
    leaderNode = node;
    const status = response?.status === 200 ? response.json : null;
    last = { httpStatus: response?.status ?? 0, leader, status };
    if (status?.state && status.state !== lastState) {
      lastState = status.state;
      await run.event('operation.state', { leader, operationId, sourceState: status.sourceState, state: status.state });
    }
    const verdict = classifyOperation(status);
    if (verdict) {
      return { ...verdict, elapsedMs: Date.now() - started, leader, state: status.state, status };
    }
    await sleep(intervalMs);
  }
  return {
    elapsedMs: Date.now() - started,
    leader: last.leader,
    outcome: OUTCOME.UNKNOWN,
    reason: last.status ? `still ${last.status.state} at deadline` : `no status from leader (http ${last.httpStatus ?? 0})`,
    state: last.status?.state ?? null,
    status: last.status,
  };
}
