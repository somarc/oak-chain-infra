// The genesis 2.4.0 record layout (src/record.mjs) and the oracle's record read (src/harness/oracle.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';

import { compareAcrossNodes, readNode } from '../src/harness/oracle.mjs';
import { blobIdOf, collectionOf, contentRootOf, createdMillis, expectedRecord, fileContentPath, isRecord, recordPath } from '../src/record.mjs';

const ROOT = '/oak-chain/aa/bb/cc/0xabc/Org/content';

test('a write lands in its collection: the genesis shape\'s, else its contentType', () => {
  assert.deepEqual(['claim', 'attestation', 'asset', 'receipt', 'page', 'file'].map(collectionOf), ['claims', 'attestations', 'assets', 'receipts', 'page', 'file']);
  assert.equal(recordPath(ROOT, { contentType: 'claim', millis: 1797552581159, proposalId: '0x7233061Aabcdef' }), `${ROOT}/claims/claim-1797552581159-7233061a`);
  assert.equal(recordPath(ROOT, { millis: 5, proposalId: '0x0123456789' }), `${ROOT}/page/page-5-01234567`);
  assert.equal(contentRootOf(`${ROOT}/page/page-5-01234567`), ROOT);
  assert.equal(fileContentPath(`${ROOT}/file/file-5-01234567`), `${ROOT}/file/file-5-01234567/file/jcr:content`);
});

test('record values: the signer as jcr:createdBy and jcr:lastModifiedBy, provenance under oak:, the blob id from jcr:data', () => {
  assert.deepEqual(expectedRecord({ message: 'm', organization: 'Org', proposalId: '0x01', wallet: '0xABC' }), {
    contentType: 'page', 'jcr:createdBy': '0xabc', 'jcr:lastModifiedBy': '0xabc', 'oak:message': 'm', 'oak:organization': 'Org', 'oak:proposalId': '0x01',
  });
  assert.equal(blobIdOf('[Binary: 6144 bytes, id=ab12#6144]'), 'ab12#6144');
  assert.equal(blobIdOf('[Binary: 64 bytes]'), null, 'no id rendered');
  assert.equal(blobIdOf(undefined), null);
  assert.equal(createdMillis({ 'jcr:created': '2026-01-01T00:00:00.005Z' }), Date.parse('2026-01-01T00:00:00.005Z'));
  assert.equal(createdMillis({ timestamp: '5' }), null, 'the pre-2.4.0 timestamp is not the log time');
  assert.equal(isRecord({ contentType: 'page', 'oak:message': 'm' }), true);
  assert.equal(isRecord({ contentType: 'page', message: 'm' }), false, 'the pre-2.4.0 record');
});

test('the oracle folds a record\'s bytes into its read, so strict equality covers them', async () => {
  const record = `${ROOT}/file/file-5-01234567`;
  const nodes = (data) => ({
    [record]: { children: ['file'], properties: { contentType: 'file', 'oak:message': 'm' } },
    [fileContentPath(record)]: { children: [], properties: { 'jcr:data': data, 'jcr:mimeType': 'image/png' } },
    [`${ROOT}/page`]: { children: ['file'], properties: {} },
  });
  const member = (store) => ({
    request: async (url) => {
      const entry = store[new URL(url).searchParams.get('path')];
      return entry ? { json: entry, status: 200 } : { json: { error: 'Node not found' }, status: 404 };
    },
  });
  const a = await readNode(member(nodes('[Binary: 3 bytes, id=aa#3]')), 'http://a', record);
  assert.deepEqual(a.properties, {
    contentType: 'file', 'file/jcr:content/jcr:data': '[Binary: 3 bytes, id=aa#3]', 'file/jcr:content/jcr:mimeType': 'image/png', 'oak:message': 'm',
  });
  const b = await readNode(member(nodes('[Binary: 3 bytes, id=bb#3]')), 'http://b', record);
  assert.deepEqual(compareAcrossNodes([{ id: 0, ...a }, { id: 1, ...b }]).differing.map((entry) => entry.name), ['file/jcr:content/jcr:data']);

  const missing = nodes('x');
  delete missing[fileContentPath(record)];
  assert.equal((await readNode(member(missing), 'http://c', record)).properties['file/jcr:content'], 'http 404', 'a record whose bytes do not read');
  assert.deepEqual((await readNode(member(nodes('x')), 'http://d', `${ROOT}/page`)).properties, {}, 'only a record has its file child folded in');
  assert.equal((await readNode(member({}), 'http://e', record)).properties, null);
});
