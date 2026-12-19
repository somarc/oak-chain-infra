// How a validator stores a write since genesis 2.4.0 (jackrabbit-oak RecordContract; its
// docs/GENESIS-AND-WRITE-SAFETY.md, "Record storage"), as /api/explore shows it: every value a string,
// a DATE as ISO-8601 UTC with milliseconds, a BINARY as "[Binary: <n> bytes, id=<blob id>]".
//
//   <content root>/<collection>/<contentType>-<millis>-<proposalId[2..10]>   record (nt:unstructured)
//     contentType, jcr:created, jcr:lastModified (log time), jcr:createdBy, jcr:lastModifiedBy (signer),
//     jcr:title (a JSON message's title), oak:message (verbatim), oak:signature, oak:proposalId,
//     oak:organization (when there is one), payload fields as typed properties
//     file (nt:file) / jcr:content (oak:Resource): jcr:data, jcr:mimeType, jcr:lastModified
//   wallet root: jcr:created, jcr:lastModified, oak:contentCount, oak:totalWrites

import { envelopeNodeName } from './tx.mjs';

export const RECORD = Object.freeze({
  contentType: 'contentType', created: 'jcr:created', createdBy: 'jcr:createdBy', lastModified: 'jcr:lastModified',
  lastModifiedBy: 'jcr:lastModifiedBy', message: 'oak:message', organization: 'oak:organization', proposalId: 'oak:proposalId',
  signature: 'oak:signature', title: 'jcr:title',
});

export const WALLET_ROOT = Object.freeze({
  contentCount: 'oak:contentCount', created: 'jcr:created', lastModified: 'jcr:lastModified', totalWrites: 'oak:totalWrites',
});

// The genesis shapes' collections; any other contentType is its own collection.
export const SHAPE_COLLECTIONS = Object.freeze({ asset: 'assets', attestation: 'attestations', claim: 'claims', receipt: 'receipts' });

export const collectionOf = (contentType = 'page') => SHAPE_COLLECTIONS[contentType] ?? contentType;

// Where a write lands under its content root (<namespace root>/<organization>/content). `millis` is the
// signed createdAt for an envelope write, the leader's clock otherwise.
export function recordPath(contentRoot, { contentType = 'page', millis, proposalId }) {
  return `${contentRoot}/${collectionOf(contentType)}/${envelopeNodeName({ contentType, createdAt: millis, proposalId })}`;
}

// The content root a record path sits under: two levels up (collection, then content root).
export function contentRootOf(storagePath) {
  return String(storagePath).split('/').slice(0, -2).join('/');
}

// A record's bytes, and their properties as the oracle folds them into the record's read.
export const FILE_CONTENT = 'file/jcr:content';
export const FILE_DATA = `${FILE_CONTENT}/jcr:data`;
export const FILE_MIME = `${FILE_CONTENT}/jcr:mimeType`;
export const fileContentPath = (storagePath) => `${storagePath}/${FILE_CONTENT}`;

// The blob id in a rendered BINARY value, or null.
export function blobIdOf(rendered) {
  const match = /^\[Binary: -?\d+ bytes, id=(.+)\]$/.exec(String(rendered ?? ''));
  return match ? match[1] : null;
}

// A record's log time in epoch millis, or null.
export function createdMillis(props) {
  const value = Date.parse(props?.[RECORD.created] ?? '');
  return Number.isFinite(value) ? value : null;
}

export const isRecord = (props) => Boolean(props) && props[RECORD.contentType] !== undefined && props[RECORD.message] !== undefined;

// The properties a committed write's record holds, as /api/explore renders them.
export function expectedRecord({ contentType = 'page', message, organization, proposalId, wallet }) {
  const signer = String(wallet).toLowerCase();
  return {
    [RECORD.contentType]: contentType, [RECORD.createdBy]: signer, [RECORD.lastModifiedBy]: signer, [RECORD.message]: message,
    [RECORD.organization]: organization, [RECORD.proposalId]: proposalId,
  };
}
