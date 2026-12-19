# Binaries in Load Tests: Blob Storage

Validators keep structured content in Oak segments and large binaries in one store per cluster: a
directory the members share on this host (the default, `<runtime root>/blobs`), or one cloud bucket or
container: AWS S3, Cloudflare R2 (S3-compatible) or Azure Blob. Every member of a cluster shares that
store; with a cloud store each keeps its own local cache under its store directory. A cloud store
(`OAK_BLOB_BACKEND` and friends) comes from your shell; see `../validators/README.md`, "Blob storage".

## Write path

A binary travels only as the validator-hosted payload of the write proposal: a multipart `file`
part (what `run-load-test.sh` sends for `BINARY_PERCENT` of its writes) or a base64 `binaryData`
field. The validator stores the bytes in the cloud store and, since genesis 2.4.0, references them
from the record's `file` child (`nt:file`): its `jcr:content` holds `jcr:data`, a binary whose blob id
is `<sha-256>#<length>`, and `jcr:mimeType`. `/api/explore` on `<record>/file/jcr:content` renders it
as `[Binary: <n> bytes, id=<blob id>]`. Clients never upload to the store themselves and never send a
content address.

## Read path

`GET /v1/binary/download-url/{blobId}` issues a signed, expiring URL for the bytes.
`../validators/tests/integration/test-binary-upload.sh` is the end-to-end gate: upload, commit,
node check, read-back through the signed URL, sha256 comparison.

## What load tests imply for the bucket

- Every binary write is a real object write to the dev bucket: size `BINARY_PERCENT` and the
  fixture files with your bucket's cost and rate limits in mind.
- `--fresh` wipes the local stores, not the bucket. Objects of earlier runs stay until the
  runtime's binary GC (or a bucket lifecycle rule) removes them.
- Clusters that run side by side need their own bucket/container; the multi-cluster wrappers
  refuse a shared one.
