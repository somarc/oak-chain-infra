// Binary bytes on every member (charter F1-06, gate D2). The strict exporter reads each validator's
// segment store over HTTP without a BlobStore, so an external binary is only identified there by its
// blob id (`contentIdentity`, listed in `unreadableBinaries`); its bytes were never compared. This
// module fetches the bytes themselves from each member through the token-gated HTTP API and compares
// SHA-256 and length with what the blob id promises and across members.
//
// Blob ids: `<sha256 hex>#<length>` for a binary in the blob store, `0x<content hex>#<length>` for one
// small enough for the data store to inline in its id (OakEnvelope.requireBinary). The validator matches
// /api/blob/<id> on the raw request URI, so an encoded `#` would not be decoded: the id is sent without
// its `#<length>` suffix (as integration/test-binary-upload.sh does), which the blob store resolves.

import { createHash } from 'node:crypto';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// What a blob id promises: { form, sha256, length }, or { form: 'unknown' } for an id of another shape.
export function blobIdExpectation(blobId) {
  const text = String(blobId ?? '');
  const hash = text.lastIndexOf('#');
  const id = hash > 0 ? text.slice(0, hash) : text;
  const length = hash > 0 && /^\d+$/.test(text.slice(hash + 1)) ? Number(text.slice(hash + 1)) : null;
  if (/^0x([0-9a-fA-F]{2})*$/.test(id)) {
    const bytes = Buffer.from(id.slice(2), 'hex');
    return { form: 'inline', length: length ?? bytes.length, sha256: sha256(bytes) };
  }
  if (/^[0-9a-fA-F]{64}$/.test(id)) return { form: 'sha256', length, sha256: id.toLowerCase() };
  return { form: 'unknown', length, sha256: null };
}

// Does `blobId` name exactly these bytes? (The written binary's id, whatever form the store chose.)
export function blobIdNames(blobId, bytes) {
  const expected = blobIdExpectation(blobId);
  if (!expected.sha256) return false;
  return expected.sha256 === sha256(bytes) && (expected.length === null || expected.length === bytes.length);
}

export function blobPathId(blobId) {
  const text = String(blobId ?? '');
  const hash = text.lastIndexOf('#');
  return hash > 0 ? text.slice(0, hash) : text;
}

// The bytes of one blob from one member: GET /api/blob/<id> with the token; when the validator requires
// signed URLs (403 blob_url_required), a signed URL from /v1/binary/download-url/<id> instead.
// Never throws: { status, sha256, length, via, error }.
export async function fetchBlob(http, node, blobId, { timeout = 30_000 } = {}) {
  const id = blobPathId(blobId);
  let via = 'token';
  let response = await http.request(`${node.url}/api/blob/${id}`, { bytes: true, headers: { Accept: '*/*' }, timeout });
  const code = response.json?.code ?? response.json?.error?.code ?? (/blob_url_required/.test(response.text ?? '') ? 'blob_url_required' : null);
  if (response.status === 403 && code === 'blob_url_required') {
    via = 'signed-url';
    const signed = await http.request(`${node.url}/v1/binary/download-url/${id}?ttl=120`, { timeout });
    const url = signed.json?.url;
    if (signed.status !== 200 || !url) {
      return { error: `download-url http ${signed.status}${signed.error ? ` (${signed.error})` : ''}`, length: null, sha256: null, status: signed.status, via };
    }
    response = await http.request(/^https?:\/\//.test(url) ? url : `${node.url}${url}`, { bytes: true, headers: { Accept: '*/*' }, timeout });
  }
  if (response.status !== 200 || !response.bytes) {
    return { error: response.error ?? (response.text ? response.text.slice(0, 160) : null), length: null, sha256: null, status: response.status, via };
  }
  return { error: null, length: response.bytes.length, sha256: sha256(response.bytes), status: 200, via };
}

// One blob on every node: per-member answers plus the verdict. `bytes`, when given, is what the client
// wrote; otherwise the blob id's promise is the reference. `matches` is null when the id's form promises
// nothing checkable (another id shape) and no bytes were given.
export async function blobEverywhere(http, nodes, blobId, { bytes = null } = {}) {
  const answers = await Promise.all(nodes.map(async (node) => ({ id: node.id, ...(await fetchBlob(http, node, blobId)) })));
  const expectation = bytes ? { form: 'written', length: bytes.length, sha256: sha256(bytes) } : blobIdExpectation(blobId);
  const readable = answers.every((answer) => answer.status === 200);
  const identical = readable && new Set(answers.map((answer) => `${answer.sha256}#${answer.length}`)).size === 1;
  const matches = !readable || !expectation.sha256 ? null
    : answers.every((answer) => answer.sha256 === expectation.sha256 && (expectation.length === null || answer.length === expectation.length));
  return { answers, blobId, expectation, identical, matches, readable, unreachable: answers.some((answer) => answer.status === 0) };
}

// Every external binary an export references: { blobId, paths } from property values whose
// `contentIdentity` is set and which are not segment-stored (those are already hashed by the exporter).
export function exportedBlobIds(exportJson) {
  const found = new Map();
  const visit = (node, nodePath) => {
    for (const property of node?.properties ?? []) {
      for (const value of property.values ?? []) {
        if (value && typeof value === 'object' && value.contentIdentity && !value.segmentStored) {
          const entry = found.get(value.contentIdentity) ?? { blobId: value.contentIdentity, paths: [] };
          entry.paths.push(`${nodePath}/@${property.name}`);
          found.set(value.contentIdentity, entry);
        }
      }
    }
    for (const child of node?.children ?? []) visit(child, nodePath === '/' ? `/${child.name}` : `${nodePath}/${child.name}`);
  };
  for (const [root, tree] of Object.entries(exportJson?.trees ?? {})) visit(tree, root);
  for (const entry of exportJson?.unreadableBinaries ?? []) {
    if (!entry?.contentIdentity) continue;
    const known = found.get(entry.contentIdentity) ?? { blobId: entry.contentIdentity, paths: [] };
    const where = `${entry.path}/@${entry.property}`;
    if (!known.paths.includes(where)) known.paths.push(where);
    found.set(entry.contentIdentity, known);
  }
  return [...found.values()].sort((a, b) => a.blobId.localeCompare(b.blobId));
}
