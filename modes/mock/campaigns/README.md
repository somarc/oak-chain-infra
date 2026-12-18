# Consensus campaigns

These are campaign definitions for the consensus test harness (`src/harness/`). It implements charter (`validators/tests/CONSENSUS-TEST-CHARTER.md`) phases 0–7 and the §9 components: preflight, evidence runner, operation client, state exporter, history checker, cluster sampler, fault controller, resource guard and reporter.

Each campaign is data: an id, a risk class (§3.3), the charter scenario IDs it covers, the scenario it runs, and that scenario's parameters. A campaign can also name `inputs` the operator must supply (`--<name>` or an environment variable); without them it refuses to run. The scenarios themselves live in `src/harness/scenarios.mjs` (classes A and B), `src/harness/fault-scenarios.mjs` (class C and F1-05), `src/harness/admission-scenarios.mjs` (signed admission F1-04, registration after failover, settlement label), `src/harness/binary-scenarios.mjs` (binary bytes F1-06; F1-03 redirect and deletes under a fault) `src/harness/mode-scenarios.mjs` (payment-mode binding: store upgrade, mixed modes) `src/harness/ordering-scenarios.mjs` (phase 2 ordering, judged by the offline history checker `src/harness/history.mjs`) and `src/harness/destructive-scenarios.mjs` (class D, phases 5–7, under the abort guard `src/harness/guard.mjs`, with the store operations of `src/harness/store-ops.mjs`).

```bash
oak-chain mock campaign list
oak-chain mock campaign run p0-preflight                                            # class A, read-only
oak-chain mock campaign run reconcile-accepted --accepted <load-run>/<name>-accepted-<ts>   # class A
oak-chain mock campaign run f1-one-write --allow-class B [--allow-live-root]         # class B, 2 writes
oak-chain mock campaign run f1-mixed-batch --allow-class B [--allow-live-root]       # class B, 21 ops
oak-chain mock campaign run d1-admission-envelope --allow-class B --runtime-root <disposable root>   # class B, needs admission.envelope=required
oak-chain mock campaign run f1-binary-convergence --allow-class B --runtime-root <disposable root>   # class B, 4 binary writes
oak-chain mock campaign run o2-settlement-label --allow-class B --runtime-root <disposable root>     # class B, 2 writes and a delete
oak-chain mock campaign run o2-settlement-label-failover --allow-class C --runtime-root <disposable root>
oak-chain mock campaign run s3-registration-after-failover --allow-class C --runtime-root <disposable root>
oak-chain mock campaign run f1-redirect-and-deletes-under-fault --allow-class C --runtime-root <disposable root>
oak-chain mock campaign run r6-upgrade-existing-store --allow-class C --runtime-root <root launched with the older jar> --older-jar <older jar> [--current-jar <jar>]
oak-chain mock campaign run q4-mixed-payment-mode --allow-class C --runtime-root <mixed-mode root>   # throwaway: leaves one member stopped
oak-chain mock campaign run o2-serialized-history --allow-class B --runtime-root <disposable root> [--envelope]            # class B, 30 ops
oak-chain mock campaign run o2-seeded-two-clients --allow-class B --runtime-root <disposable root> [--history-seed N]    # class B, 2 clients, 48 ops
oak-chain mock campaign run o2-same-wallet-collision --allow-class B --runtime-root <disposable root>                     # class B, 14 ops
oak-chain mock campaign run o2-immediate-post-commit-reads --allow-class B --runtime-root <disposable root> [--follower-bound-seconds 5]   # class B, 6 ops
oak-chain mock campaign run r6-stale-follower-replay --allow-class D --runtime-root ~/oak-chain-charter/destructive [--writes 12 --deletes 3]   # class D, 17 ops
oak-chain mock campaign run d5-crash-windows --allow-class D --runtime-root ~/oak-chain-charter/destructive [--windows post-202,processing,durability-pending,post-commit]
oak-chain mock campaign run r6-empty-follower-bootstrap --allow-class D --runtime-root ~/oak-chain-charter/destructive   # erases one stopped follower
oak-chain mock campaign run r6-snapshot-validation --allow-class D --runtime-root ~/oak-chain-charter/destructive        # corrupts one stopped follower's snapshot
oak-chain mock campaign run b7-backpressure --allow-class D --runtime-root ~/oak-chain-charter/destructive [--attempts 200 --concurrency-per-client 4]
```

Harness writes and deletes are signed with legacy EIP-191 by default. `--envelope` (or `OAK_TX_ENVELOPE=1`) signs them as EIP-712 admission envelopes instead, using the domain the cluster publishes on `/v1/blockchain/config` (`modes/mock/TRANSACTION-CONTRACT.md`). The run's `manifest.json` records the mode in `signing`, and each ledger row in `signing`.

| Campaign | Class | What it proves |
|---|---|---|
| `p0-preflight` | A | **Provenance:** jar SHA-256, repo HEADs and dirty state, every process started after the jar was built, validator configuration (`/v1/config`) captured. **Process identity:** each pid file names the process serving its port. **Leader and quorum:** one agreed leader across rounds, full membership, reachability and quorum. **Role parity:** the role matches across `/health`, consensus and Aeron, and Prometheus agrees. **Idle check:** a short idle window. |
| `f1-one-write` | B | **F1-01:** one plain write is accepted, then COMMITTED (durability ACKED). It is present on every validator, with the exact submitted values, and is strictly identical across nodes. **F1-01b:** the same checks for a value containing quotes, backslashes, unicode and form-reserved characters. |
| `f1-mixed-batch` | B | **F1-02 (packing):** one registered wallet commits 6 setup writes, then fires 3 rounds of write, delete, write, delete, write concurrently at the leader so they share a packing window. In Oak a delete is an append without the node, so packing is legitimate; the outcome must not depend on it. Every committed delete's node is absent from the head (404) on every validator, and every burst write holds exactly its submitted values. The API does not expose batch membership, so the end state is asserted either way. `--rounds`, `--terminal-seconds` and `--convergence-seconds` override the parameters. |
| `reconcile-accepted` | A | Every write a load run reported as accepted (from `CAPTURE_WRITE_ACCEPTS=true`) reached a terminal outcome. Each one is present on every validator, carries the right proposal identity, and is strictly identical across nodes. |
| `f1-duplicate-proposal` | B | **F1-05:** a committed write is resent byte for byte (same proposalId and signature), and a second write is resent while still in flight. Each proposal must leave exactly one node on every validator. A write's node name embeds the leader's clock, so a second effect would land at a new path; the harness counts nodes under the parent that end with the proposal prefix. |
| `d1-admission-envelope` | B | **F1-04, signed admission:** needs a cluster whose policy is `admission.envelope=required`. **(g)** One valid envelope write is accepted with `operationId` equal to its digest, then COMMITTED, exact and identical everywhere. Its path derived from the signed `createdAt` is a diagnostic. **Refusals, with no mutation:** **(a)** a legacy EIP-191 write (`400 envelope_required`); **(b)** the accepted envelope under another proposalId (`400 proposal_id_mismatch`); **(c)** a fresh envelope sent with a swapped binary; **(d)** a tampered message; **(e)** a passed deadline; **(f)** the accepted envelope resent (duplicate). For (c)–(f) only a 4xx is required; the actual code is a diagnostic. No refused proposalId is ever COMMITTED, and the strict state digest after the refusals equals the one before. **(g)** An envelope delete of the written node commits, leaves every head, and the digests match. The positive write runs first, so a validator that refuses every envelope cannot pass. |
| `f1-binary-convergence` | B | **F1-06 (gate D2):** a 64-byte and a 6 KiB binary, each written with legacy signing (skipped as a diagnostic when the cluster requires envelopes) and as an envelope, as the multipart file part. Each COMMITS, its node holds one `jcr:blobId` naming the written bytes on every member, and the **bytes** read back from every member (`GET /api/blob/<id>` with the token, or a signed URL from `/v1/binary/download-url/<id>` when the validator requires one) equal the written bytes in SHA-256 and length. Then every external binary the strict export references anywhere in the store (`contentIdentity`, up to `maxStoreBinaries`) is fetched from every member: readable everywhere, identical, and matching its blob id. Whether the large binary got a SHA-256 id (blob store) rather than an inlined `0x…` id is a diagnostic. |
| `o2-settlement-label` | B | **Gate D6:** `settlement` is `simulated` on `/v1/blockchain/config` (with mode `mock`) of every member, on the 202 of a write and a delete, and on `/v1/ops/operations/{id}` and `/v1/proposals/{id}/status` of every member (the leader from its queue, followers from replicated state). On `/v1/settlement/proposals/{id}` every 200 says `simulated` and the verifying leader answers 200; that the other members answer 404 (mock proofs live in the verifying leader's memory) is a diagnostic. |
| `o2-settlement-label-failover` | C | **Gate D6, S3-04:** the above, then a leader TERM: the survivors answer the earlier write's ops and status from replicated state with `simulated`, a write through the new leader is labelled the same on all surfaces, and so is every member after the old leader restarts. |
| `s3-registration-after-failover` | C | **S3-04, gate D5:** a writer and an idle wallet register on the leader **only** (the harness otherwise registers everywhere, which hides this). The writer commits two writes; the leader is stopped (`mode: term`, or `kill`); both wallets write through the new leader. **Diagnostics:** the writer accepted (its registration rebuilt from its content, `findClientRegistrationByWallet`) or 403, and the idle wallet 403: registration's fate is a pending x402 decision. **Required:** every accepted write COMMITS; every refusal is a 4xx that leaves no operation; after the old leader restarts every committed write is present with its values on every member exactly once, and the digests match. |
| `f1-redirect-and-deletes-under-fault` | C | **F1-03, F1-02, S3-02 (gate D7):** a write posted to each follower answers 307/308 with `Location` naming the leader and the route (asserted, not followed), and creates no operation; resent once to the `Location` it commits with exactly one node per member; a delete posted to a follower is redirected the same way. Then, with one follower SIGKILLed, six operations go to the leader at once: two binary writes (64 B, 6 KiB) and four **envelope** deletes: two single nodes, an organization subtree holding three writes, and a second wallet's whole namespace (its wallet root) holding two. Every one COMMITS; after the follower is back every deleted node and everything under it is absent (404) on every member, a sibling outside the subtree is kept, the binaries' bytes match on every member, and the strict digests are equal. |
| `r6-upgrade-existing-store` | C | **Gate D3, R6-01 variant:** needs `--older-jar` (or `OAK_UPGRADE_FROM_JAR`); refuses to run without it. The cluster must have been launched with that jar; it must predate the store binding. Writes and a delete commit under the older jar, every store is checked to have no `payment-mode.properties`, and the strict digest is taken. Every member is stopped (SIGTERM), then the root is relaunched with the current jar (`--current-jar`, `OAK_UPGRADE_TO_JAR`, or the workspace build) through `start-cluster.sh` **without** `--fresh`, from the launch record. **Required:** every store now has `payment-mode.properties` with `mode=mock`, `chainId=0`; `/v1/blockchain/config` says mock everywhere; the content and the delete survive and the digest equals the one before; a new write commits and converges. That the binding was written by this start (log line, file time) is a diagnostic. |
| `q4-mixed-payment-mode` | C | **Gate D4, throwaway only:** needs a root launched with one member in `local` mode (below). With a mock leader (leadership is moved off the local member first if needed), the first replicated write COMMITS on the two mock members, and the local member **stops**: its log names the #37 reason (`runs in payment mode 'local' but the write was admitted in mode 'mock'`) and its process exits or it no longer serves as a cluster member. The mock members hold the write and their digests match. **Nothing applied on the local member:** its head answers 404 when it still serves HTTP; otherwise its store is read from disk (`StateExporter --store`) and the write's node is absent (that its digest equals the pre-write cluster digest is a diagnostic). The member is left stopped. |
| `o2-serialized-history` | B | **O2-01:** one client, one wallet, two namespaces: 30 writes and deletes from a fixed cycle (write, delete the oldest or newest live node, delete again a node already gone), each awaited to its outcome. **Required:** all 30 COMMITTED (a delete of a gone target commits too); the history check below; the strict digest is identical on every member; under each namespace every member's strict export holds exactly the nodes the check judged. `--ops` (≤50) changes the length. |
| `o2-seeded-two-clients` | B | **O2-02:** two closed-loop clients run 24 operations each, drawn from a fixed seed (`historySeed`, `--history-seed`): writes and deletes in their own namespace and in a shared one (a third wallet both hold), and one delete of the other client's node signed with their own wallet. **Required:** every own and shared operation COMMITTED; the wrong-owner delete refused (4xx) or REJECTED; the history check; digest and export as O2-01. That the clients' operations overlapped in time is a diagnostic. |
| `o2-same-wallet-collision` | B | **O2-03:** one wallet, organization and content type. Six writes sent at once to the leader (as envelopes they even share `createdAt`); three deletes of one committed node at once; two write/delete races on one path (envelope: the write's path is derived before sending, and both go at once; legacy: the delete goes the moment the write's 202 names its path). **Required:** every write COMMITTED at its own path (no collision, no silent overwrite: the history check); all same-target deletes COMMITTED and the node absent; each raced path ends `present` or `absent` as a serial order of the committed write and delete admits, the same on every member; digest and export. **Diagnostics:** envelope paths are the derived ones; each race's final state matches the order `appliedAt` shows. |
| `o2-immediate-post-commit-reads` | B | **O2-04:** four writes then two deletes, one at a time. The moment the leader reports COMMITTED, the node is read from that leader and every follower, then every 50 ms until current. **Required:** the leader's first read shows the change (read-your-commit; `leaderReadYourCommit: "diagnostic"` in the campaign demotes it), and every follower is current within `followerBoundSeconds` (default 5 s, `--follower-bound-seconds`); the history check. **Diagnostic:** each follower's staleness window (first read, p50/p95/max), in `reads/O2-04-windows.json`. COMMITTED promises a majority, not every member, so followers get a bound, not read-your-commit. |
| `o2-convergence` | A | **O2-05:** the strict typed state digest of `/` (hidden nodes included) is identical on every validator. |
| `s3-follower-term` / `s3-follower-kill` | C | **S3-01/02:** one follower is stopped (SIGTERM, no escalation) or SIGKILLed. Five writes commit with the remaining majority, the follower restarts and catches up, every value is exact on all members, and the digests match. |
| `s3-leader-term` | C | **S3-04:** after three committed writes the leader is stopped in a quiet window. One new leader within 90 s, the writes are preserved, and the old leader rejoins as a follower. |
| `s3-leader-kill` | C | **S3-05, D5-05:** six writes are fired at the leader, which is SIGKILLed as soon as they are accepted. The new leader cannot report operations the old one accepted (status lives in leader memory), so each is resolved from state: on every survivor (APPLIED), on none (ABSENT), or on some (DIVERGENT, always a failure). Every in-flight proposal is then resent with the same proposalId: ABSENT ones must commit, and none may end with two nodes. |
| `q4-quorum-envelope` | C | **Q4-01/02/03:** with followers stopped down to a majority a write commits; one more stopped and a write is refused or never commits, and its path is never readable; with every member back a sentinel write commits and the no-quorum write ends on every member or on none. |
| `d5-crash-windows` | D | **D5-01..05, durability crash windows.** The crash is a SIGKILL of the leader (it holds the operation status and drives the commit); followers are paused (SIGSTOP, `member.sh pause`) to hold each window. **post-202 (D5-01):** killed the moment the 202 is observed; the proposal must be on every survivor or none. **processing (D5-02):** both followers paused *before* the submit; held while the leader reports PROCESSING and its head lacks the node; required ABSENT on the survivors afterwards (anything else is a commit without quorum, as is the leader applying it during the hold). **durability-pending (D5-03):** one follower paused before the submit; the moment the node is on the leader's head with durability not ACKED, the other follower is paused; held while durability stays PENDING; required APPLIED on the survivors (it was committed in the Aeron log). **post-commit (D5-04):** killed after COMMITTED (ACKED); required APPLIED; then every member is SIGKILLed and restarted from its store (no `--fresh`) and it is still there once. A window that cannot be held is retried with a new proposal (`windowAttempts`, default 2), else `window-reached` is UNKNOWN. **Every window:** a proposal reported COMMITTED before the crash is present after it; the proposal resent with the same proposalId to the new leader (**D5-05**) commits when it was lost (409 `duplicate_proposal` when applied is a diagnostic); after the old leader restarts exactly one node carries it on every member. **Finally:** the history check (every accepted proposal one terminal outcome, committed ones present everywhere once, no unexplained node, members identical) and the strict digest. Timing (ms from 202 to the SIGKILL, every leader view during the hold) in `windows/D5-0x-<window>.json`. |
| `r6-stale-follower-replay` | D | **R6-03:** two writes, one follower stopped (SIGTERM; `mode: kill` for SIGKILL), 12 writes and 3 deletes committed by the majority, the follower restarted. **Required:** within 180 s of the restart the history check passes on every member (it replayed every write and delete it missed, no duplicate effect, identical nodes) and the strict digest is identical. How it came back (snapshot or log replay, from its log) is a diagnostic. |
| `r6-empty-follower-bootstrap` | D | **R6-04:** 8 writes and 2 deletes, the digest; one follower stopped and its store directory **erased** (everything but `validator-keystore.properties` and `pq-identity.properties`, as `--fresh` does for every member; Oak store, Aeron cluster and archive, config); two writes while it is empty; restarted. **Required:** it serves within 300 s, the history check passes on every member (deletes included) and the strict digest is identical. The bootstrap path (`log-replay` / `snapshot` / `refused`, from its log) is recorded in `store/R6-04-bootstrap.json`. |
| `r6-snapshot-validation` | D | **R6-05:** writes until the follower logs `📸 Snapshot written` (needs a small `snapshotEntryInterval`; otherwise `snapshot.taken` is UNKNOWN and nothing is touched), then a write and a delete after it and the digest; the follower is stopped, `ClusterTool recording-log` finds its latest valid service snapshot (serviceId 0) and the first archive segment of that recording is **truncated** to 96 bytes (`corruption: flip` inverts bytes instead); one more write; one start, observed. **Required:** it either refuses to start with a clear error in its log (e.g. `Snapshot load failed`), or it starts and its strict digest equals the others' (`restore.no-silent-divergence`); hanging, or exiting without an error, fails. A refused member is then erased and bootstrapped as **cleanup** (diagnostic only). File inventory, recording-log entries and the before/after size and SHA-256 are in `store/R6-05-snapshot.json`. |
| `b7-backpressure` | D | **B7-01..03:** needs a cluster launched with small queue limits (below). **Precondition (required):** every member's `/v1/config` shows `max.pending.messages` ≤ 64, `backpressure.timeout.ms` ≤ 2000, `hard.max.pending.proposals` ≤ 256; otherwise no traffic is sent. Two clients, at most 200 writes in all, each keeping 4 requests outstanding without waiting for outcomes, for at most 120 s. **B7-01:** every answer is a 202 or a governed rejection (429/503 with a code, e.g. `503 queue_overloaded`); no other 4xx or 5xx and no transport failure; at least one governed rejection (else UNKNOWN: the limits were not reached); no validator process exited or was replaced (the guard also watches); no OOM, `Too many open files`, fatal or MediaDriver crash in any log. **B7-02:** every accepted write reaches COMMITTED, REJECTED or FAILED within 300 s; every queue, overflow, persistence and spool gauge of `/v1/ops/snapshots/queue` back to its pre-traffic value on every member within 300 s; the history check (a rejected write has no effect) and the strict digest. **B7-03:** the leader's overload-reject and finalized counters against the client counts is a diagnostic; the required row records that the proof is per operation and by state, never by counters. |
| `r6-restart-graceful` / `r6-restart-hard` | C | **R6-01/02:** writes and a signed delete commit, every member is stopped (SIGTERM) or SIGKILLed and restarted with its store. Values are exact, the delete holds, and the strict digest after the restart equals the digest before it. |

**Rules**
- Every run writes an evidence bundle, `<runtime-root>/runs/<run-id>/`, before its first action:
  - `manifest.json`: provenance, target, approvals and parameters;
  - `timeline.ndjson`, `ledger.ndjson` and `samples.ndjson`;
  - `assertions.tsv`: the charter §5.3 columns plus `kind`;
  - `summary.json` and `report.md`.
- A run passes only if every *required* assertion is PASS; `UNKNOWN` fails it. *Diagnostic* rows are reported but never decide the result.
- Class B and above require `--allow-class`. The long-lived legacy root (`~/oak-chain`) also requires `--allow-live-root` (charter §3.2) for class B, and never accepts class C: faults run only against a disposable root.
- **Class D** (destructive) needs `--allow-class D` **and** a runtime root proven disposable: strictly inside `~/oak-chain-charter/`, or holding the marker file `.oak-chain-disposable` (`touch <root>/.oak-chain-disposable`). The legacy root, every `OAK_PROTECTED_ROOTS` entry and any directory containing one are refused under every flag (`--allow-live-root` and `OAK_ALLOW_LIVE_ROOT` do not apply); paths are compared physically, so a symlink to the live root is the live root. The refusal comes before the first request and before the evidence directory. A store is erased or a snapshot corrupted only after the same check is repeated, the member directory resolves to `<root>/validator-<id>` inside the root, and the member is down (no live pid, nothing on its port).
- **Abort guard** (charter §4.2, `src/harness/guard.mjs`): every class D campaign runs under it. Every second it reads `/health` of every member; every 5 s it samples validator RSS and CPU (`ps`), free disk under the root (`df`), swap (`sysctl vm.swapusage`) and, every 30 s, the root's size (`du`). It trips on two LEADERs in two consecutive samples, no LEADER for more than 90 s, free disk below 10 GiB, root growth above 5 GiB, combined RSS above 45% of RAM or CPU above 600% for 2 min, swap +1 GiB within 5 min, and (`b7-backpressure`, which plans no fault) any validator exit or pid change. A trip stops the scenario at its next step (a traffic generator before its next attempt), paused members are resumed as cleanup, and `guard.no-abort` FAILs with the reason; `guard/<scenario>.json` holds the samples' extremes and the trip. A guard that obtained no resource sample makes `guard.resources-observed` UNKNOWN.
- Faults (class C) go through `lifecycle/member.sh` only (`src/harness/faults.mjs`): it checks that the pid's command line names this root's store, never escalates a graceful stop to SIGKILL, and the harness never sets `OAK_ALLOW_LIVE_ROOT`. Every fault scenario starts only on a settled cluster (all members up, one agreed leader) and must leave it settled. A cluster whose launch record has a watchdog restarting members is not a valid target: launch with `--no-watchdog`.
- A 202 is "accepted", never "committed". Operation status lives on the leader (`/v1/ops/operations/{id}`), and the harness re-discovers the leader on every poll.
- `/api/explore` is still used for per-write value checks. Convergence is judged by the strict exporter (`tools/state-exporter/StateExporter.java`, `src/harness/exporter.mjs`): it opens each validator read-only over its HTTP segment store (the same path federation mounts use), walks `/` with Oak types, array order and hidden nodes, and hashes a canonical JSON (charter §8). External binaries are identified by blob id: the read-only store has no BlobStore, so the exporter does not re-hash their bytes and lists each one in `unreadableBinaries`; `f1-binary-convergence` fetches those bytes from every member over HTTP (`src/harness/blobs.mjs`). With one shared `blob.backend=file` directory, every member reads the same file: the check proves each member resolves and serves the right bytes, not that independent copies agree. `StateExporter --store <validator dir>` exports a stopped member's store from disk.

## Suites

A suite runs an ordered list of campaigns against one target into one directory with one report:

```bash
oak-chain mock campaign suites
oak-chain mock campaign suite rebaseline --runtime-root ~/oak-chain-charter/rebaseline --allow-class B,C
```

- Every campaign's risk class is authorized before the first action.
- Output: `<runs-dir>/suite-<id>-<stamp>/` with each campaign's own run directory inside, plus `manifest.json` (jar and provenance), `gc.json` (GC status on every member before and after), `summary.json` and `report.md`. The report lists every campaign, the ones not run, and each failing or unknown required assertion.
- After each class C or D campaign the cluster must settle within `--recovery-seconds` (default 180); otherwise the remaining campaigns are not run and the suite fails.
- A suite passes only if every campaign ran and passed.

`rebaseline` covers charter phases 0–4 and 6 on a fresh disposable cluster. Launch one with a pinned jar (ports chosen to stay clear of the default 8090 cluster):

```bash
R=~/oak-chain-charter/rebaseline
CLUSTER_RUNTIME_ROOT=$R PID_DIR=$R/pids LOG_DIR=$R/logs CLUSTER_WALLET_FILE=$R/cluster-keystore.properties \
AERON_DIR_BASE=$R/aeron-media OAK_CLUSTER_NAME=charter-rebaseline OAK_VALIDATOR_HTTP_BASE_PORT=8490 \
AERON_CLUSTER_BASE_PORT=9400 OPS_PROXY_PORT=8798 \
OAK_CONSENSUS_JAR=/abs/path/oak-segment-consensus-<commit>.jar \
  modes/mock/validators/lifecycle/start-cluster.sh --fresh --no-watchdog --no-load-observer --wait-seconds 180
```

### The `admission` suite

`admission` runs `p0-preflight`, `d1-admission-envelope`, `f1-binary-convergence`, both settlement campaigns, `s3-registration-after-failover`, `f1-redirect-and-deletes-under-fault` and `o2-convergence` on one disposable cluster launched with `OAK_ADMISSION_ENVELOPE=required` (as `rebaseline`, plus that variable). Pass `--envelope` so harness writes are envelopes:

```bash
oak-chain mock campaign suite admission --runtime-root ~/oak-chain-charter/admission --allow-class B,C --envelope
```

`r6-upgrade-existing-store` and `q4-mixed-payment-mode` need launches of their own and are not in a suite.

### The `ordering` suite

`ordering` runs `p0-preflight`, the four phase 2 campaigns above and `o2-convergence` (class A and B only, no faults) on one disposable cluster launched as for `rebaseline`. On a cluster launched with `OAK_ADMISSION_ENVELOPE=required`, pass `--envelope`:

```bash
oak-chain mock campaign suite ordering --runtime-root ~/oak-chain-charter/ordering --allow-class B [--envelope]
```

**The history check** (`src/harness/history.mjs`, charter §9 component 5) judges each campaign's history: one entry per proposal (client, wallet, kind, path, invoke and terminal times on one monotonic clock, outcome) against every node each member holds in the run's namespaces, read after the operations end until it passes or `convergenceSeconds` passes. The validator documents one Aeron log that every member applies in order, COMMITTED as applied and flushed by a majority, and one effect per `proposalId` (oak-segment-consensus `README.md` "How it works", `docs/OPERATION-LIFECYCLE.md`). From these follows real-time precedence: an operation whose COMMITTED was observed before another was invoked comes first. **Required checks:** every accepted proposal has one terminal outcome; distinct proposals never share a path; every committed write has exactly one node, at its path, with its values; no refused or REJECTED proposal has an effect; no node in the namespaces is unexplained; each path's final state is one that a serial order of the committed operations, respecting real-time precedence, admits (an UNKNOWN or durability-FAILED operation may count either way); the members hold identical nodes. **Diagnostics:** the order `appliedAt` shows (the Aeron command timestamp, read from `/v1/proposals/{id}/status` on members answering from replicated state; equal within a packed batch) against real-time precedence and against each client's invocation order, and the final state against that order. Per-client order of operations in flight at the same time is not documented, so it is never required. Each campaign writes `history/<scenario>.json` (history, observation, verdict) and `history/<scenario>.md` (one row per check, then each counterexample with the operations involved).

### The `destructive` suite (class D)

`destructive` runs `p0-preflight`, `r6-stale-follower-replay`, `d5-crash-windows`, `r6-empty-follower-bootstrap`, `r6-snapshot-validation`, `b7-backpressure` and `o2-convergence` on **one throwaway cluster**. Launch it fresh under `~/oak-chain-charter/` with the destructive settings (ports clear of the default 8090 cluster):

```bash
R=~/oak-chain-charter/destructive
CLUSTER_RUNTIME_ROOT=$R PID_DIR=$R/pids LOG_DIR=$R/logs CLUSTER_WALLET_FILE=$R/cluster-keystore.properties \
AERON_DIR_BASE=$R/aeron-media OAK_CLUSTER_NAME=charter-destructive OAK_VALIDATOR_HTTP_BASE_PORT=8490 \
AERON_CLUSTER_BASE_PORT=9400 OPS_PROXY_PORT=8798 \
OAK_CONSENSUS_JAR=/abs/path/oak-segment-consensus-<commit>.jar \
OAK_PROPOSAL_PERSISTENCE_ENABLED=true OAK_FILESTORE_FLUSH_INTERVAL_MS=2000 OAK_CLUSTER_SNAPSHOT_ENTRY_INTERVAL=20 \
OAK_CONSENSUS_MAX_PENDING_MESSAGES=32 OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS=1000 \
OAK_PROPOSAL_HARD_MAX_PENDING=128 OAK_PROPOSAL_PAYLOAD_SPILL_MAX_BYTES=67108864 \
EXTRA_JAVA_OPTS="-Xms256m -Xmx768m" \
  modes/mock/validators/lifecycle/start-cluster.sh --fresh --no-watchdog --no-load-observer --wait-seconds 180
oak-chain mock campaign suite destructive --runtime-root $R --allow-class D
```

| Variable | Validator property | Destructive value | Why |
|---|---|---|---|
| `OAK_PROPOSAL_PERSISTENCE_ENABLED` | queue `persistence.enabled` | `true` (the default, recorded) | charter phase 5: crash windows with queue persistence on |
| `OAK_FILESTORE_FLUSH_INTERVAL_MS` | `FileStoreFlushTuningConfig` `flush.interval.ms` | `2000` (default 250) | a member votes durable only after a flush, so D5-03's window (applied, durability PENDING) stays open for up to 2 s instead of 250 ms; COMMITTED takes up to 2 s longer |
| `OAK_CLUSTER_SNAPSHOT_ENTRY_INTERVAL` | `AeronClusterConfig` `snapshotEntryInterval` | `20` (default 10000) | R6-05 needs a snapshot within its 30-write budget; R6-03/R6-04 then also restart across snapshots |
| `OAK_CONSENSUS_MAX_PENDING_MESSAGES` | queue `max.pending.messages` | `32` (charter 32–64) | B7 small limits |
| `OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS` | queue `backpressure.timeout.ms` | `1000` (charter 1–2 s) | B7 |
| `OAK_PROPOSAL_HARD_MAX_PENDING` | queue `hard.max.pending.proposals` | `128` (charter 128–256) | B7: past it a write answers `503 queue_overloaded` |
| `OAK_PROPOSAL_PAYLOAD_SPILL_MAX_BYTES` | queue `payload.spill.max.bytes` | `67108864` (64 MiB) | B7 |
| `EXTRA_JAVA_OPTS` | JVM | `-Xms256m -Xmx768m` | charter §4.1 heap caps |

All of these are recorded in the launch record (`OAK_LAUNCH_CONFIG_KEYS`), so a member that `member.sh` restarts during a campaign comes back with its peers' settings; run the campaigns from a shell that does not export different values (member.sh refuses a restart whose environment disagrees with the record). Any one campaign can also run alone on such a cluster (`oak-chain mock campaign run <id> --allow-class D --runtime-root $R`); `b7-backpressure` refuses to send traffic to a cluster without the small limits, and `r6-snapshot-validation` reports UNKNOWN without a snapshot. A root outside `~/oak-chain-charter/` must carry `.oak-chain-disposable`.

**Per campaign:**
- `d5-crash-windows`: SIGKILLs the leader four times and, for D5-04, every member once; pauses followers (SIGSTOP) for at most `windowSeconds` (20 s) per window. Each window leaves all three members up and settled. `--windows` runs a subset; `--hold-ms` (1500) is how long a window must hold before the crash.
- `r6-stale-follower-replay`: one follower stopped and restarted; 17 operations.
- `r6-empty-follower-bootstrap`: erases one stopped follower's store; it must rebuild from the cluster (allow up to `--bootstrap-seconds`, 300).
- `r6-snapshot-validation`: corrupts one stopped follower's latest snapshot; if it refuses to start, the cleanup erases and bootstraps it so the suite can continue (`repair: false` in the campaign leaves it down). Needs the jar's `io.aeron.cluster.ClusterTool` (in the validator jar) and `java` (the launch record's `OAK_JAVA_HOME` when set).
- `b7-backpressure`: at most 200 writes from 2 clients; the cluster's queues must return to baseline within 300 s. Run it last on a cluster: its rejected and committed writes stay in the store.

### Store upgrade (`r6-upgrade-existing-store`)

The older jar must be new enough for the current launchers (validator settings as configuration files, jackrabbit-oak `0876c3fcb0`) and older than the store binding (jackrabbit-oak #36, `3ee6bbcc13`): for example a jar built from `6b617755d1` (the #35 merge). It predates signed envelopes, so keep the default policy (`both`) and legacy signing (no `--envelope`).

```bash
R=~/oak-chain-charter/upgrade
CLUSTER_RUNTIME_ROOT=$R PID_DIR=$R/pids LOG_DIR=$R/logs CLUSTER_WALLET_FILE=$R/cluster-keystore.properties \
AERON_DIR_BASE=$R/aeron-media OAK_CLUSTER_NAME=charter-upgrade OAK_VALIDATOR_HTTP_BASE_PORT=8490 \
AERON_CLUSTER_BASE_PORT=9400 OPS_PROXY_PORT=8798 OAK_CONSENSUS_JAR=/abs/path/older.jar \
  modes/mock/validators/lifecycle/start-cluster.sh --fresh --no-watchdog --no-load-observer --wait-seconds 180
oak-chain mock campaign run r6-upgrade-existing-store --runtime-root $R --allow-class C \
  --older-jar /abs/path/older.jar --current-jar /abs/path/current.jar
```

The campaign relaunches the root itself (`start-cluster.sh --no-watchdog --no-load-observer`, the launch record's settings, `OAK_CONSENSUS_JAR=<current jar>`); afterwards the launch record names the current jar.

### Mixed payment mode (`q4-mixed-payment-mode`)

One member runs in `local` mode against a local chain; the others in mock. Start a Hardhat node from `oak-chain-smart-contracts` (installed with `npm ci`) with `ValidatorPaymentV5` deployed; it prints the values for the launch and runs until interrupted:

```bash
oak-chain mock chain up --contracts-dir /abs/path/oak-chain-smart-contracts --port 8545 --out $R/chain.json
# OAK_MIXED_MEMBER_CONTRACT_ADDRESS=0x…   OAK_MIXED_MEMBER_MODE=local   OAK_MIXED_MEMBER_RPC_URL=http://127.0.0.1:8545
```

The contracts repo pins its Hardhat network to chain id 1337, while `local` mode attests 31337: the helper runs the repo's own `hardhat` with a temporary configuration that wraps the repo's and sets 31337, and deploys with `tools/hardhat-chain/deploy-payment.cjs` (no file is written in that repo; Hardhat may compile into its `artifacts/`). Then launch fresh with the member override (`start-cluster.sh` refuses it without `--fresh`, with the cluster's own mode, or with a non-loopback RPC URL; the launch record keeps it so `member.sh` restarts that member in the same mode):

```bash
R=~/oak-chain-charter/mixed
OAK_MIXED_MEMBER=2 OAK_MIXED_MEMBER_MODE=local OAK_MIXED_MEMBER_RPC_URL=http://127.0.0.1:8545 OAK_MIXED_MEMBER_CONTRACT_ADDRESS=0x… \
CLUSTER_RUNTIME_ROOT=$R PID_DIR=$R/pids LOG_DIR=$R/logs … modes/mock/validators/lifecycle/start-cluster.sh --fresh --no-watchdog --no-load-observer --wait-seconds 180
oak-chain mock campaign run q4-mixed-payment-mode --runtime-root $R --allow-class C
```

Provenance names the jar from the launch record and, when `<jar>.provenance` exists (`source=<commit> dirtyFiles=<n> branch=<b>`), the jackrabbit-oak commit it was built from.
