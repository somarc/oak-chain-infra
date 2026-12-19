# Valid transaction contract (as implemented by oak-segment-consensus)

The runtime is the protocol authority. Every mock script, load generator and harness client in this repo must produce transactions that are valid by these rules, not just transactions that mock mode happens to accept. The SDK and docs are clients of this contract, not its source.

Mock mode simulates only the payment: registration, the `proposalId` format and every signature check are the same as in the chain-backed modes. The settlement-proof checks (declared `ethereumTxHash`, proof kind, binary capability) stay chain-backed only.

**Source:** `jackrabbit-oak` `feature/blockchain-aem-poc`; line citations are at `a7c3538730`, behaviour is current through `7ddf1535bc`. Paths below are relative to `oak-segment-consensus/src/main/java/org/apache/jackrabbit/oak/segment/`. The settlement contract is `oak-chain-smart-contracts/contracts/ValidatorPaymentV5.sol`.

## Write: `POST /v1/propose-write`

Accepted as form-urlencoded or multipart (`http/server/handlers/WriteProposalHandler.java`).

| Field | Rule | Enforced where | Mock mode |
|---|---|---|---|
| `walletAddress` | `0x` + 40 hex. Normalized to lower case; no EIP-55 checksum check. | `WalletValidator` (API, 400) | same |
| `proposalId` | **Required.** `0x` + 64 hex (32 bytes), client-chosen and never used before. In chain-backed mode it is the id passed to `payWrite(proposalId, capabilityFlags)` and must be non-zero and unused (`ValidatorPaymentV5.sol:131-141`). | `WriteProposalHandler` (API, 400) | any unique 32-byte value |
| `ethereumTxHash` | **Required.** `0x` + hex, at least 8 characters (API). In chain-backed mode it **must equal** the confirmed settlement transaction hash, and the proof kind must be WRITE (`ProposalQueueManagerOptimized.java:2302-2324`). | API 400, then verifier rejection | The verifier skips the comparison. The mock bridge synthesizes `txHash = proposalId` (`evm/impl/SimpleEvmBridge.java:269`), so a conformant mock client sends `ethereumTxHash = proposalId`. |
| `signature` | **Required.** `0x` + hex (API). In chain-backed mode it must be a **`personal_sign` by `walletAddress` over exactly `message`**, i.e. 65-byte r‖s‖v with v = 27/28 (`ProposalQueueManagerOptimized.java:2376-2410`, `consensus/security/EthereumSignatureVerifier.java`). **Runtime prefix:** standard EIP-191, `"\x19Ethereum Signed Message:\n" + utf8ByteLength(message) + message` (since `a1741502c6`; before it, Java `String.length()`, i.e. UTF-16 code units, which matched standard wallets only for ASCII). | API 400 (format), then verified at API entry (401), in the verifier, and by every member on apply. | same (since jackrabbit-oak `fix/mock-admission-parity`; before it, mock skipped the entry and verifier checks, so a bad signature was accepted and then dropped on apply) |
| `message` | Any string; no length or character rules. It is **signed verbatim**. If empty, the API substitutes `"Test content at <ts>"`. | — | same |
| `contentType` | Any string; defaults to `page`. | — | same |
| `organization` | Optional; `^[a-zA-Z0-9_-]{1,64}$` (`WalletPathUtil.validateOrganization`). | API 400 | same |
| `namespace` | Optional, `jackrabbit-oak` `feature/enterprise-federation`: the enterprise namespace (an address) a listed writer writes into; default the signer's wallet. Lower-cased. **Not covered by the signature.** With a committed directory: 202 when this cluster's ACTIVE enterprise owns it and the signer is the namespace wallet or a listed writer, else `307 wrong_cluster`, `403 namespace_unclaimed`, `403 writer_not_authorized` or `503 enterprise_inactive`; without a directory a namespace other than the signer is `400 namespace_requires_federation`. Content lands under `/oak-chain/XX/YY/ZZ/<namespace>/`. Deletes take the same field. | API (`ShardWriteAuthorityEnforcer`) and replicated apply (`NamespaceAuthority`) | same |
| `paymentTier` | Accepted but **not read**. The tier comes from the settlement proof. | — | ignored |
| Binary | Validator-hosted upload only: a multipart `file` part or a base64 `binaryData` field on the write. The validator stores it in its cloud blob store; it is read back through `GET /v1/binary/download-url/{blobId}` (signed URL). The former `ipfsCid` and `intentToken` parameters are removed. | API 400 | same |
| Client registration | The wallet must be registered via `/v1/register-client` (otherwise 403). A registration is kept only by the validator that received it, so clients register on every member a write may reach, including a later leader. | API | same (mock no longer auto-registers on first write) |
| Routing | Only the leader accepts writes (followers answer 307). Writes for another shard are redirected 307 by shard authority. | API 307 | same |
| Payment proof | `from` must equal `walletAddress`; `to` must be the settlement contract. | verifier | simulated with `from = walletAddress` |

**Outcome contract:**
- **Accepted:** 202 with `operationId = proposalId`.
- **Status:** `GET /v1/ops/operations/{id}`, served by the leader only (followers return 404). States: `QUEUED` → `PROCESSING` → `COMMITTED` (PROCESSED with durability ACKED), or `FAILED` (with `sourceState=REJECTED`, or durability FAILED) or `TIMED_OUT`.
- **Legacy status:** `GET /v1/proposals/{id}/status` also reports `REJECTED`.

## Delete: `POST /v1/propose-delete`

| Field | Rule |
|---|---|
| `walletAddress`, `proposalId`, `ethereumTxHash` | As for writes. The settlement call is `payDelete`, and the proof kind must be DELETE. |
| `contentPath` | **Required.** |
| `signature` | **Required.** **Target contract (decided): `personal_sign` over exactly `contentPath`**, matching the SDK's `signDeleteProposal`. **Before `2ae8d600e1`:** the queued DELETE carried `message = ""` (`ProposalQueueManagerOptimized.java:1603`), so chain-backed verification was over the **empty string**, binding nothing. Fixed in `2ae8d600e1` (on `feature/blockchain-aem-poc`). It verifies over `contentPath` at API entry (401), in the verifier and on apply, in every mode including mock. |

## Signed admission envelope (EIP-712), being introduced

Design: W3 signed admission envelope (§2.1–2.4, §2.8). The validator side is not merged yet; the cluster setting `admission.envelope` (`legacy`, `both`, `required`) decides which forms it accepts, and chain modes will always require the envelope. Until the policy flips, this repo still signs legacy forms by default.

- **Signature:** `eth_signTypedData_v4` by `walletAddress` over `OakWrite` or `OakDelete`; 65 bytes r‖s‖v, v = 27/28.
- **`proposalId` is the digest:** `keccak256(0x1901 ‖ domainSeparator ‖ hashStruct(value))`. The validator recomputes it from the received fields, message and binary bytes, so a captured signature cannot be resent under another id.
- **Domain:** `{name: "Oak Chain", version: "1", chainId, salt}`, where `salt` is the cluster's genesis `integrityDigest`. Mock has **no** `chainId` field. Published at `GET /v1/blockchain/config` as `envelopeDomain`; clients read it and never hard-code it.
- **Types** (field order is part of the hash):
  - `OakWrite(address wallet,string namespace,string organization,string contentType,bytes32 messageHash,bytes32 binarySha256,uint64 binarySize,string mimeType,uint64 createdAt,uint64 deadline,bytes32 salt)`
  - `OakDelete(address wallet,string namespace,string contentPath,uint64 deadline,bytes32 salt)`
  - `messageHash` = keccak256 of the UTF-8 message. Without a binary, `binarySha256` is 32 zero bytes, `binarySize` is 0 and `mimeType` is `""`. `namespace` is `""` for the signer's own wallet. `createdAt` is client time in ms; `deadline` is in seconds and checked at admission only. `salt` is 32 random bytes.
- **Form fields:**
  - every envelope: `envelopeVersion=1`, `walletAddress`, `signature`, `proposalId` (the digest), `deadline`, `salt`, and `ethereumTxHash` (still the proposal id in mock);
  - writes add `message`, `contentType`, `organization`, `namespace`, `mimeType` and `createdAt`. A binary still goes as the multipart `file` part: its SHA-256 and size are signed, not sent;
  - deletes add `contentPath` and `namespace`;
  - signed strings are sent even when empty.
- **Write path:** derived from signed fields and genesis, `<namespace root>/<organization>/content/<collection>/<contentType>-<createdAt>-<proposalId[2..10]>` (see "Stored record").
- **Refusals under `required`** (campaign `d1-admission-envelope`):
  - a legacy form: `400 envelope_required`;
  - a proposalId that is not the digest: `400 proposal_id_mismatch`;
  - a swapped binary, a tampered message or a passed deadline: a 4xx whose code the design leaves open;
  - a resent envelope: the existing duplicate refusal (`409 duplicate_proposal`).

## Stored record (genesis 2.4.0)

Source of truth: jackrabbit-oak `RecordContract` and `oak-segment-consensus/docs/GENESIS-AND-WRITE-SAFETY.md`, section "Record storage" ([jackrabbit-oak #52](https://github.com/somarc/jackrabbit-oak/pull/52)). `src/record.mjs` is this repo's one description of it; the harness, the fakes and the scripts follow it.

- **Path:** `<content root>/<collection>/<contentType>-<millis>-<proposalId[2..10]>`. The collection is the genesis shape's (`claim` → `claims`, `attestation` → `attestations`, `asset` → `assets`, `receipt` → `receipts`), else the contentType itself (`page` → `page`). An envelope write takes `millis` from the signed `createdAt`, a legacy write from the leader's clock.
- **Record** (`nt:unstructured`): `contentType`; `jcr:created` and `jcr:lastModified` (the replicated log time, `DATE`, identical on every member); `jcr:createdBy` and `jcr:lastModifiedBy` (the signer); `jcr:title` (the title of a JSON message); `oak:message` (verbatim), `oak:signature`, `oak:proposalId`, `oak:organization` (when there is one); payload fields as typed properties.
- **Bytes:** the child `file` (`nt:file`), whose `jcr:content` (`oak:Resource`) holds `jcr:data` and `jcr:mimeType`. `/api/explore` renders `jcr:data` as `[Binary: <n> bytes, id=<blob id>]`; that blob id is the one `/api/blob/` and `/v1/binary/download-url/` take.
- **Wallet root:** `jcr:created`, `jcr:lastModified` (`DATE`), `oak:contentCount`, `oak:totalWrites`.
- **Removed:** on the record `message`, `timestamp`, `wallet`, `signature`, `source`, `organization`, `oak:title`, `oak:body`, `oak:tags`, `oak:metaJson`, `oak:payloadJson`, `jcr:blobId`, `oak:binaryStorageMode`, `jcr:data` and `jcr:mimeType`; on the wallet root `wallet`, `walletCreated`, `lastWrite`, `nodeType`, `description`, `contentCount` and `totalWrites`.
- **HTTP JSON keys are unchanged:** `/v1/wallets/content` items keep `name`, `contentType`, `timestamp` and `message` and add `collection`; `/v1/explorer/wallets/{address}` `meta` keeps `contentCount`, `totalWrites`, `walletCreated` and `lastWrite` and drops `nodeType`.
- **Oracles:** value fidelity compares `contentType`, `oak:message`, `oak:proposalId`, `oak:organization`, `jcr:createdBy` and `jcr:lastModifiedBy`. The oracle's read of a record folds in `file/jcr:content` (as `file/jcr:content/<name>`), so strict equality across members covers the bytes as it did when they sat on the record. The semantic diagnostic ignores the log-time dates.
- A store is applied only by the code whose genesis version sealed it, so it never mixes layouts: these checks need a cluster initialised by #52 or later.

## Runtime gaps found against valid transactions

All found by conformant clients (harness campaigns, load runs) and fixed on `feature/blockchain-aem-poc` at `7ddf1535bc`. A cluster still running an older jar shows them until it is rebuilt.

| Gap | Symptom with valid transactions | Fixed in |
|---|---|---|
| **Truncated values** | Replicated fields ended at the first escaped quote and were never unescaped; a `message` with `"` was stored truncated on every validator. Payloads over 64 KiB were cut at the wrapped 16-bit frame length. | `4cfa810b86` (JsopTokenizer decoder), `c709290164` (derived `oak:*` properties) |
| **Packed DELETE stayed in the head** | In Oak a delete is an append like any write (a revision without the node), so packing deletes with writes is legitimate, but a DELETE packed with writes from the same wallet was routed to `applyWrite`: the node stayed with `contentType=delete`, `message=""`, while the operation reported COMMITTED (6/6 in `f1-mixed-batch`). | `c3d797282e` (batch items routed by `operation`) |
| **Concurrent writes shared a path** | Node names were `<contentType>-<millis>`; concurrent writes from one wallet/org/type collided, all COMMITTED, only the last survived (3/9 in `f1-mixed-batch`). | `0c99cb44b7` (`<contentType>-<millis>-<proposalId 8 hex>`) |
| **Per-node timestamps** | Apply stamped `timestamp`, `walletCreated`, `lastWrite` from each node's clock, so committed state differed per node. | `1cbca7e717` (Aeron cluster-log timestamp) |
| **Applied write reported REJECTED** | A lost durability ACK latched the tracker; replay acks were dropped and the proposal ended REJECTED although applied everywhere (1/1,064 in a light run). | `213266ed3e` (re-emit on replayed ack), `782e74117a` + `7ddf1535bc` (PROCESSED never becomes REJECTED; durability FAILED instead) |
| **Non-ASCII signatures** | The UTF-16 length prefix rejected standard EIP-191 signatures over non-ASCII text in chain-backed mode. | `a1741502c6` |

Still open (source-confirmed, not reproduced): packing sorts a wallet's proposals by path, so a subtree delete can overtake an earlier child write (`cross-lane-issues/jackrabbit-oak-packing-sorts-by-path-reorders-subtree-delete.md`).

## Conformant builder in this repo

`src/tx.mjs` (CLI: `oak-chain tx key|write|delete|verify`, `--namespace 0x…` for federated writes and deletes) is the single builder that every script and the harness use.
- **Proof against the runtime:** `test/tx.test.mjs` verifies its signatures with the validator jar's own `EthereumSignatureVerifier`, covering ASCII, empty, quotes, unicode, astral characters, content paths and long messages, plus a standard EIP-191 signature over non-ASCII text (accepted) and an old UTF-16-length one (rejected). Wrong signers and wrong messages must be rejected. `OAK_CONSENSUS_JAR` points the test at another build of the jar.
- **Envelopes:** `buildEnvelopeWrite` and `buildEnvelopeDelete` take the cluster `domain` (from `fetchEnvelopeDomain(baseUrl)`, which reads `envelopeDomain` with the validator token). `verifyEnvelopeForm` recomputes the digest from received fields the way the validator's entry checkpoint does. `test/tx.test.mjs` reproduces the ethers 6.15 golden vectors in `fixtures/oak-envelope-vectors.json` exactly: domain separator, struct hash, digest and signature, for mock and chain domains, a UTF-8 message, a binary (`fixtures/binaries/do-it-live.jpeg`) and deletes. The harness signs envelopes with `--envelope` or `OAK_TX_ENVELOPE=1`; the default stays legacy until the validator change is merged.
- **Test keys:** deterministic and public by design (`--index N`, or `--prefix HH` for a shard-local wallet). They exist only for test traffic.

## Open contract questions (owner: jackrabbit-oak)

1. **What a write signature binds.** Legacy signatures cover `message` only, not `proposalId`, path or `organization`. The EIP-712 envelope (above) binds all of them, the binary and a deadline.
2. **Ordering of overlapping operations from one wallet.** Per-wallet FIFO, or path order with a guard so a DELETE never overtakes an earlier proposal under its subtree? (See the open gap above.)
