# Validator Tests (Sepolia Mode)

Focused validation scripts for local validator clusters.

## Available Scripts

- `validator-api-smoke.sh`
  - Probes validator API/cluster endpoints across nodes.
- `test-binary-upload.sh`
  - Uploads a binary as the validator-hosted payload of a chain-backed, signed write, then reads it
    back through `GET /v1/binary/download-url/{blobId}` and compares sha256 (checks shared with mock:
    `../../../mock/validators/tests/lib/_binary_readback_lib.sh`). `REQUIRE_SIGNED_URL=true` fails when
    the validator issues no signed URLs instead of reading `/api/blob`.
  - Requires a real settlement from env and fails if any is missing:
    `PROPOSAL_ID` (the id passed to `ValidatorPaymentV5.payWrite`), `TX_HASH`
    (the confirmed `payWrite` transaction hash) and `OAK_TEST_PRIVATE_KEY` (the
    paying wallet's key, which signs the write via `oak-chain tx write --key`).
    Nothing is invented; see `../../../mock/TRANSACTION-CONTRACT.md`.

## Prerequisites

- Validator cluster running (see `../lifecycle/start-cluster.sh`).
- `curl` + `python3` installed.
- `node` (20+, with this repo's `npm install`) and `jq` for `test-binary-upload.sh`.

## Usage

```bash
# API/cluster smoke
./validator-api-smoke.sh

# Binary upload + read-back (after a real payWrite from the signing wallet)
PROPOSAL_ID=0x... TX_HASH=0x... OAK_TEST_PRIVATE_KEY=0x... ./test-binary-upload.sh
```
