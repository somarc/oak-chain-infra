# Mock Validators

Validator-only local operations for Oak Chain mock mode.

## Scope

- Starts/stops local `oak-segment-consensus` validator nodes.
- Binaries go to a directory the cluster's validators share (`<runtime root>/blobs`) unless your shell
  configures a cloud bucket/container (AWS S3, Cloudflare R2 or Azure Blob); see
  [Blob storage](#blob-storage). No local blob daemon is involved.
- Excludes Sling starter, EDS startup, and SDK build orchestration.

## Key Scripts

- `lifecycle/start-cluster.sh`
  - Launches validator nodes 0/1/2 in background.
  - Optional `--build` compiles `oak-segment-consensus` and any optional validator-side modules present in the current `jackrabbit-oak` branch before launch, stamping the jar's manifest with the `jackrabbit-oak` commit and whether the tree had uncommitted or untracked changes (`Oak-Source-Revision`, `Oak-Source-Dirty`; the mock console shows it as the member's jar, `*` when dirty). A failed build stops the launch.
  - Checks the blob storage settings (`lib/blob-storage.sh`) before anything is stopped, wiped or launched, and fails naming the missing variables.
  - Refuses an `EXTRA_JAVA_OPTS` that still carries a validator `-D` option before anything is stopped or launched, naming the variable to use instead (see [Validator configuration](#validator-configuration)).
  - Writes `$PID_DIR/cluster-launch.env` (size, ports, Aeron dirs, the sharding, federation and GC variables, `EXTRA_JAVA_OPTS`, the blob store by name: backend, bucket/region/endpoint or container, never credentials) so single members can later be restarted with identical membership and configuration. One `KEY=VALUE` per line, value verbatim after the first `=`, never sourced (`lifecycle/lib/launch-record.sh`).
  - Resolves the JDK once (`OAK_JAVA_HOME`; else, on macOS, the installed JDK of release `OAK_JAVA_MAJOR`, default 25, the LTS the product's CI tests; else the `java` on PATH), refuses any other release unless `OAK_JAVA_ANY=1` (an experiment), and records it with `OAK_CONSENSUS_INGRESS_AUTH` (`off` or `ml-dsa-65`), so a member restarted later runs the JDK and ingress mode its peers run (`lifecycle/lib/java-runtime.sh`). A missing or broken `OAK_JAVA_HOME` stops the launch. Ingress defaults to `off`, and to `ml-dsa-65` (`off` refused) when the cluster's mode or `OAK_MIXED_MEMBER_MODE` is chain-backed (`local`, `sepolia`, in any case): those validators refuse to start without it. With `ml-dsa-65` it creates each member's ML-DSA-65 identity from the jar when missing, with the workspace `.env.local` loaded as the validators load it (so a `VALIDATOR_WALLET_PASSPHRASE` kept there seals it), and writes `<runtime root>/pq-trusted-keys.txt` listing exactly this membership (`lifecycle/lib/ingress-auth.sh`).
  - Starts the support services through `lifecycle/start-services.sh` (sleep guard, validator failure watchdog, load bottleneck observer; `--no-caffeinate`, `--no-watchdog`, `--no-load-observer` to skip). Validators, OPS proxy and services each run in their own session (`lifecycle/lib/detach.sh`), so they outlive the shell, terminal or agent that started them.
  - Also starts OPS proxy adapter from `oak-chain-edge-worker`:
    - `OPS_MOCK_MODE=proxy OPS_UPSTREAM_BASE=http://127.0.0.1:8090 node src/ops-api-worker.mjs`
- `lifecycle/console.sh` (`oak-chain mock console`)
  - Interactive console: start/stop the cluster, start/stop/kill/restart single members, live member, quorum and service status.
  - Every action runs a lifecycle script; destructive actions and quorum-breaking member stops ask first.
- `lifecycle/start-services.sh [--no-caffeinate] [--no-watchdog] [--no-load-observer]`
  - Starts the support services that are not running and leaves running ones alone; the console runs it (`s`) when every member is up but a service died.
- `lifecycle/member.sh start|stop|kill|restart|status <member-id>`
  - Per-member lifecycle. Members boot independently inside a static Aeron membership, so stopping one never shrinks the cluster.
  - `start` clears only that member's Aeron media-driver dir; cluster/archive state is kept so the member catches up from its peers.
  - Reads cluster size, ports, Aeron dirs, the sharding, federation and GC variables, `EXTRA_JAVA_OPTS`, the blob store, the jar, the JDK and the ingress mode from `$PID_DIR/cluster-launch.env` (written by `start-cluster.sh`) and refuses to start a member if your environment's membership, configuration, blob store, jar, JDK or ingress mode differs. A restarted member of a sharded cluster keeps its shard map; an `EXTRA_JAVA_OPTS` (JVM options only) set in your environment wins, with a warning when it differs from the record.
  - Refuses `start` and `restart` in a chain-backed cluster (`local` or `sepolia`) whose launch record has ingress `off` or none, as a cluster launched before the `ml-dsa-65` default has: its validators refuse to start without `ml-dsa-65` and every member needs the same keys. Stop the whole cluster and relaunch it with `start-cluster.sh`; `stop`, `kill` and `status` still work.
  - Only signals a pid whose command line names that member's store directory, so a stale or reused pid is never killed.
- `lifecycle/stop-cluster.sh`
  - Stops validator nodes 0/1/2 and OPS proxy using PID files.
  - Stops validator failure watchdog.
- `lifecycle/status-cluster.sh`
  - Checks validator `/health` endpoints (including each member's `blobStoreType`), the recorded blob store, and OPS proxy `/ops/v1/overview`.
  - Includes watchdog status.
- `lifecycle/start-3x2.sh`
  - Starts two separate 3-node clusters for local sharding proof.
  - Reuses `start-cluster.sh` twice with scoped runtime roots, non-overlapping ports, and inverse shard ownership.
  - `start/stop/status-3x2.sh` run the `-3x3.sh` scripts with the 3x2 config packs and an empty `CLUSTER_C_CONFIG`, which skips cluster C.
  - Disables watchdog/load-observer by default for the dual-cluster topology.
  - Reads shared cluster defaults from `config/3x2-common.env` and per-cluster overrides from `config/3x2-cluster-a.env` / `config/3x2-cluster-b.env`.
  - Refuses to start unless each cluster has its own bucket/container (`CLUSTER_<A|B|C>_BLOB_*`, see below).
- `lifecycle/stop-3x2.sh`
  - Stops the local dual-cluster topology cleanly, cluster B first then cluster A.
- `lifecycle/status-3x2.sh`
  - Shows health and sharding posture for both local clusters.
- `lifecycle/start-fed-3x2.sh` / `stop-fed-3x2.sh` / `status-fed-3x2.sh`
  - Enterprise-federation topology: cluster A (enterprise `0xa1…a1`, HTTP 8290/8292/8294, Aeron 9800, OPS proxy 8797) and cluster B (enterprise `0xb2…b2`, HTTP 8390/8392/8394, Aeron 10200, OPS proxy 8798), federated through one static-file directory (`$FED_3X2_ROOT/directory.json`, `OAK_FEDERATION_DIRECTORY_FILE`) instead of `OAK_SHARDING_*` routes. Config: `config/fed-3x2-*.env`.
  - Root-bound: they act only on `$FED_3X2_ROOT/cluster-{a,b}` (default root `$HOME/oak-chain-federation/3x2`) and refuse any root equal to, under, above or symlinked into `$HOME/oak-chain` (`lifecycle/lib/fed-3x2.sh`). `--fresh` resets only those roots and moves the directory file aside.
  - `start-fed-3x2.sh` requires `OAK_CONSENSUS_JAR` (the jar built from `jackrabbit-oak` `feature/enterprise-federation`), refuses `--build`, refuses ports held by anything outside the federation roots, keeps watchdog and load observer off, and requires `FED_3X2_A_BLOB_*` / `FED_3X2_B_BLOB_*`: a bucket/container per cluster, distinct from each other and from your shell's `OAK_BLOB_*` store.
  - `FED_3X2_B_GC=test` launches cluster B (only) with the GC test profile (`FED_3X2_GC_TEST_PROFILE` in `lifecycle/lib/fed-3x2.sh`: tail GC every minute, full every two, size-delta guard off, binary GC every minute with a one-minute grace and a 30 s delete delay, as `OAK_GC_*` variables; plus `-Doak.gc.backoff=0`, Oak's own JVM option, in `EXTRA_JAVA_OPTS`). Both land in B's launch record. Explicit `OAK_GC_<NAME>=<value>` settings and `-Doak.gc.backoff=<value>` are accepted too; anything else is refused, and so is the old `FED_3X2_B_GC_JAVA_OPTS`. Cluster A keeps the runtime defaults; the federation packs ignore `OAK_SHARDING_*`, `OAK_GC_*` and `EXTRA_JAVA_OPTS` from your shell.
  - Proof: `tests/routing/federation-3x2-smoke.sh`, then `federation-3x2-failover.sh` and `federation-3x2-gc.sh` (see `tests/README.md`).
- `debug/run-validator-node.sh`
  - Runs one validator node directly for focused debugging. Writes the member's configuration to `<store>/config` (`src/validator-config.mjs`) and starts the validator with `--config` on it; see [Validator configuration](#validator-configuration).
  - `OAK_CONSENSUS_JAR=/abs/path.jar` runs that exact jar instead of the workspace search (which is otherwise unchanged) and prints its sha256; `OAK_CONSENSUS_JAR_SHA256` refuses the jar if its content changed. `start-cluster.sh` hashes it once, passes the hash to every member and stores path and hash in the launch record, so `member.sh` restarts the same jar and refuses another one.
- Attaching a Java debugger
  - There is no separate debug launcher. Pass JDWP through `EXTRA_JAVA_OPTS`, bound to loopback, to one member: `EXTRA_JAVA_OPTS='-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005' ./lifecycle/member.sh restart 1`. A member restart is a class C action: on the protected live root it needs explicit approval (charter §3.2). Your environment's `EXTRA_JAVA_OPTS` replaces the recorded one for that start (sharding and the other validator settings come from the recorded variables, not from it). Never bind JDWP to `*`.
- `monitoring/validator-failure-watchdog.sh`
  - Polls validator health and captures post-mortem bundles when a validator transitions from UP to DOWN.
  - Post-mortem output path:
    - `~/oak-chain/postmortem/validator-<node>-<timestamp>/`
  - Captures status/API/process evidence and recent logs to preserve root-cause clues.
- `monitoring/triage-validator-logs.sh`
  - Fast forensic summary across validator logs (blob store failures, standby mismatch loop, Aeron retries, rate-limit pressure, queue stress, fatal/exception events).
  - Writes a timestamped report to:
    - `~/oak-chain/logs/validator-triage-<timestamp>.txt`
  - Useful right after load tests or cluster incidents.
- `monitoring/mock-scale-staircase-monitor.sh`
  - Polls a running mock staircase log, prints progress snapshots, and captures an investigation bundle when the run stalls or fails.
  - Default targets:
    - run log: `/tmp/oak-mock-scale-staircase-overnight.log`
    - artifact root: `/tmp/oak-mock-scale-staircase-artifacts`
  - Investigation output:
    - `/tmp/oak-mock-scale-staircase-artifacts/monitoring/mock-scale-staircase-investigation-<timestamp>/`

## Validator configuration

The validator reads every setting from `<PID>.cfg.json` files in its `--config` directory and none from
`-D` options or its own environment (oak-segment-consensus README, "Configuration"); a removed `-D`
option makes it refuse to start. `debug/run-validator-node.sh` rewrites `<store>/config` on every start
with `src/validator-config.mjs`: it removes the directory's `*.cfg.json` and `*.cfg` files and writes one
pretty-printed file per PID from the launcher's own values (member id, hostnames, peers, self URL, Aeron
base port, socket buffers, wallet keystore) and these environment variables. An unset or empty variable
leaves the property at the validator's default. `GET /v1/config` (`oak-chain config show`, or
`config changed` for what differs from the defaults) shows what is in effect.

- Sharding: `OAK_SHARDING_LOCAL_PREFIXES` (turns sharding on), `OAK_SHARDING_REMOTE_ROUTES`,
  `OAK_SHARDING_REMOTE_TOKEN=validator` (remote mounts send the shared validator token; without it they get
  401 from the other clusters' segment routes and no cluster reads another shard; needs a jar with sharding
  `remote.token`, jackrabbit-oak c02304f182 or later).
- Federation: `OAK_FEDERATION_ENTERPRISE_ID`, `OAK_FEDERATION_MODE`, `OAK_FEDERATION_REGISTRY`,
  `OAK_FEDERATION_DIRECTORY_FILE`, `OAK_FEDERATION_POLL_MS`, `OAK_FEDERATION_RPC_URL`,
  `OAK_FEDERATION_MOUNT_TOKEN=validator` (other enterprises' mounts send the shared validator token; the fed-3x2
  pack sets it; needs a jar with federation `mount.token`, jackrabbit-oak 044586cf58 or later).
- Segment GC: `OAK_GC_ENABLED`, `OAK_GC_TAIL_INTERVAL_MS`, `OAK_GC_FULL_INTERVAL_MS`,
  `OAK_GC_RETAINED_GENERATIONS`, `OAK_GC_FORCE_TIMEOUT_SECONDS`, `OAK_GC_ESTIMATION_SIZE_DELTA_BYTES`,
  `OAK_GC_MEMORY_THRESHOLD_PERCENT`. Binary GC: `OAK_GC_BINARY_ENABLED`, `OAK_GC_BINARY_INTERVAL_MS`,
  `OAK_GC_BINARY_GRACE_MS`, `OAK_GC_BINARY_DELETE_DELAY_MS`.
- Proposal queue: `OAK_PROPOSAL_BATCH_MAX`, `OAK_PROPOSAL_FINALIZATION_CHUNK_SIZE`,
  `OAK_PROPOSAL_FINALIZATION_CHUNK_DELAY_MS`, `OAK_PROPOSAL_PERSISTENCE_ENABLED`,
  `OAK_PROPOSAL_PERSISTENCE_FLUSH_MS`, `OAK_PROPOSAL_PERSISTENCE_FLUSH_BATCH`, `OAK_PROPOSAL_PERSISTENCE_DIR`,
  `OAK_CONSENSUS_MAX_PENDING_MESSAGES`, `OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS`, `OAK_PROPOSAL_HARD_MAX_PENDING`
  (`hard.max.pending.proposals`), `OAK_PROPOSAL_PAYLOAD_SPILL_MAX_BYTES` (`payload.spill.max.bytes`),
  `OAK_ADMISSION_ENVELOPE` (`both` or `required`). Durability: `OAK_FILESTORE_FLUSH_INTERVAL_MS` (FileStore
  `flush.interval.ms`; a member votes durable after a flush).
- HTTP rate limiting: `OAK_RATE_LIMIT_ENABLED` (mock default `false`), `OAK_RATE_LIMIT_REQUESTS_PER_SECOND`,
  `OAK_RATE_LIMIT_BURST_SIZE`, `OAK_RATE_LIMIT_GLOBAL_RPS`, `OAK_RATE_LIMIT_WRITE_RPS`.
- Aeron cluster: `OAK_CLUSTER_ENV`, `OAK_CLUSTER_SESSION_TIMEOUT_SECONDS`, `OAK_CLUSTER_MAX_CONCURRENT_SESSIONS`,
  `OAK_CLUSTER_SNAPSHOT_INTERVAL_MS`, `OAK_CLUSTER_SNAPSHOT_ENTRY_INTERVAL` (`snapshotIntervalMs`, `snapshotEntryInterval`),
  `OAK_HEALTH_PEER_PROBE_MODE`, `OAK_CONSENSUS_INGRESS_AUTH`, `AERON_SOCKET_SNDBUF` / `AERON_SOCKET_RCVBUF`.
- Security: `OAK_VALIDATOR_AUTH_TOKEN` (see [Validator API token](#validator-api-token)),
  `OAK_VALIDATOR_AUTH_REQUIRED`, `OAK_CONSENSUS_VERIFY_SIGNATURES_ON_APPLY`, `VALIDATOR_WALLET_PASSPHRASE`.
- Storage: the `OAK_BLOB_*` variables of [Blob storage](#blob-storage), `OAK_BLOB_URL_*`, `OAK_SEGMENT_*`.
- Payments: `OAK_BLOCKCHAIN_MODE`, `OAK_BLOCKCHAIN_CONTRACT_ADDRESS`, `OAK_BLOCKCHAIN_RPC_URL`,
  `OAK_BLOCKCHAIN_CONTRACT_CODEHASH`, `OAK_BLOCKCHAIN_GAS_PRICE_GWEI`, `OAK_BLOCKCHAIN_GAS_WRITE_*`.

Credentials never go into a file. The token, the wallet passphrase, blob keys, connection strings, the
blob URL keyring and RPC URLs (which often carry an API key) are written as `$[env:NAME]` references the
validator resolves from the environment it inherits (`;default=` where the variable may stay unset).

`EXTRA_JAVA_OPTS` is for JVM options only: heap, JDWP, Aeron and Agrona's own properties
(`aeron.rcv.initial.window.length`), the logging bootstrap (`oak.log.*`, `logback.*`) and Oak's own
`oak.gc.backoff`, `oak.blob.fileCache.*`, `oak.segment.{aws,azure}.lock.*`. The launchers refuse one that
still carries a validator setting (`consensus.*`, `aeron.cluster.*`, `oak.sharding.*`, `oak.federation.*`,
`oak.gc.*`, `oak.proposal.*`, `rate.limit.*`, `tls.*` and the rest), naming the variable to use. Settings
without a variable here (TLS, the dashboard URL, file store flush tuning, Aeron snapshot and reachability
tuning) keep the validator defaults with these launchers.

The launchers also refuse a consensus jar that predates configuration files, since it would ignore
`--config`. A cluster launched before this change cannot restart one member at a time: its launch record
pins the old jar (and may carry `-D` options in `EXTRA_JAVA_OPTS`). Rebuild oak-segment-consensus, stop
the whole cluster, and start it again with `start-cluster.sh`, moving any `-D` setting to its variable
(for example `-Doak.consensus.ingressAuth=ml-dsa-65` becomes `OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65`).

## Config

- `config/mock.env`
- `config/3x2-common.env`
- `config/3x2-cluster-a.env`
- `config/3x2-cluster-b.env`
- `config/fed-3x2-common.env`, `config/fed-3x2-cluster-a.env`, `config/fed-3x2-cluster-b.env`

## Smoke Validation

- `tests/smoke/validator-api-smoke.sh`
- `tests/routing/sharding-3x2-smoke.sh`
- `tests/routing/federation-3x2-smoke.sh`
- `tests/routing/federation-3x2-gc.sh` (after the smoke; cluster B launched with `FED_3X2_B_GC=test`)
- `monitoring/mock-scale-staircase-monitor.sh`

## Troubleshooting

- `TROUBLESHOOTING.md`
  - captures the `2026-03-22` local `3x2` Aeron findings
  - explains why MediaDriver directory isolation and Aeron transport port
    isolation are separate problems
  - documents the current single-host blocker: `oak-segment-consensus` still
    hardcodes Aeron topology around port base `9000`

## Blob storage

Validators store binaries in one store per cluster, shared by all its members: a directory on this
host (the default), one cloud bucket (AWS S3, Cloudflare R2, any S3-compatible store) or one Azure Blob
container. Every start, member restart and `debug/run-validator-node.sh` checks the settings first and
fails naming the missing variables (`lifecycle/lib/blob-storage.sh`).

Shared directory (default, validators on one host): with `OAK_BLOB_BACKEND` unset, the launchers set
`OAK_BLOB_BACKEND=file` and `OAK_BLOB_FILE_PATH=<cluster runtime root>/blobs`, so no account or
credential is needed. Replicated writes carry blob ids, not bytes: every member resolves an id in the
same directory, which is why this only works while all members run on one host. Validators on several
hosts need a cloud store.

```bash
# optional: another absolute directory, shared by every validator of the cluster
export OAK_BLOB_BACKEND=file
export OAK_BLOB_FILE_PATH=/Volumes/scratch/oak-blobs/single-cluster
```

With a cloud store each member keeps its own local cache under its store directory.

**Secrets come from your shell environment** (or the gitignored workspace `.env.local`). The
launcher writes the store's name into the validator's configuration and its credentials only as
`$[env:…]` references, which the validator resolves from the environment it inherits; nothing is passed
as a `-D` option, because `-D` values show up in `ps`. The scripts refuse a credential in `EXTRA_JAVA_OPTS`,
never write one to a file or the launch record, and never print one.

AWS S3:

```bash
export OAK_BLOB_BACKEND=aws
export OAK_BLOB_AWS_BUCKET=my-oak-dev-bucket
export OAK_BLOB_AWS_REGION=us-east-1            # default us-east-1
# Credentials: the AWS SDK chain (AWS_PROFILE, or AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN),
# or an explicit pair (both or neither):
# export OAK_BLOB_AWS_ACCESS_KEY_ID=...
# export OAK_BLOB_AWS_SECRET_ACCESS_KEY=...
```

Cloudflare R2 (S3-compatible):

```bash
export OAK_BLOB_BACKEND=aws
export OAK_BLOB_AWS_BUCKET=my-oak-dev-bucket
export OAK_BLOB_AWS_REGION=auto
export OAK_BLOB_AWS_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
export OAK_BLOB_AWS_ACCESS_KEY_ID=...            # R2 API token key id
export OAK_BLOB_AWS_SECRET_ACCESS_KEY=...        # R2 API token secret
```

Azure Blob:

```bash
export OAK_BLOB_BACKEND=azure
export OAK_BLOB_AZURE_CONNECTION_STRING='DefaultEndpointsProtocol=https;AccountName=...;AccountKey=...;EndpointSuffix=core.windows.net'
export OAK_BLOB_AZURE_CONTAINER=oak-dev
```

One store per cluster:

- Members of one cluster share the store; separate clusters never do (one cluster's binary GC does
  not see the other's references and could delete its blobs). `start-3x2.sh` / `start-3x3.sh` (also for the `5x3` / `5x3x3` packs) and
  `start-fed-3x2.sh` refuse two clusters that resolve to the same directory or bucket/container.
- File store: leave `OAK_BLOB_FILE_PATH` unset for side-by-side clusters; each then uses
  `<its runtime root>/blobs`. The overrides below are for cloud stores only.
- Sharded packs: `CLUSTER_A_BLOB_AWS_BUCKET`, `CLUSTER_B_BLOB_AWS_BUCKET`, `CLUSTER_C_BLOB_AWS_BUCKET`
  (or `CLUSTER_<X>_BLOB_AZURE_CONTAINER`) override the shell's bucket/container for that cluster;
  unset, a cluster uses the shell's.
- Federation 3x2 with a cloud store: `FED_3X2_A_BLOB_AWS_BUCKET` / `FED_3X2_B_BLOB_AWS_BUCKET` (or
  `FED_3X2_<A|B>_BLOB_AZURE_CONTAINER`) are required, with no fallback: the shell's store belongs to
  the long-lived cluster.
- The backend and credentials are shared by all clusters started from one shell.
- The launch record names the store (backend, directory, bucket, region, endpoint, or container); `member.sh`
  restarts a member on it and refuses a different one in your environment, and `start-cluster.sh`
  refuses to relaunch a root's stores on another store unless `--fresh`.
- Runs that use one root after another (the staircase phases, `--fresh`) reuse the store: `--fresh`
  wipes the validator stores, not `<root>/blobs` or the bucket. Give long-lived roots their own bucket if
  another root's binary GC must not see their blobs.

Binaries are uploaded only as the validator-hosted payload of the write proposal (multipart `file` or
base64 `binaryData`) and read back through `GET /v1/binary/download-url/{blobId}` (signed URL);
`tests/integration/test-binary-upload.sh` proves the round trip.

## Validator API token

Every local cluster runs with a validator API token (`OAK_VALIDATOR_AUTH_TOKEN`). A validator with a token
answers 401 unless the `Authorization` header carries it, on every route but `GET /health` and
`GET /health/local` (`/v1/ops/snapshots/{health,runtime,storage}` need it too); validators send it to each
other.

- The first launch creates `~/.config/oak-chain/validator-auth-token` (mode 0600, 32 random bytes as hex);
  every later launch and every cluster of this user on this host reuse it. `OAK_VALIDATOR_AUTH_TOKEN_FILE`
  moves it. A token file other users can read is refused.
- An exported `OAK_VALIDATOR_AUTH_TOKEN` wins over the file: export the same value on every host whose
  validators form one cluster.
- The validators and the OPS proxy (`OPS_UPSTREAM_AUTH_TOKEN`) inherit the token through the environment;
  the validator's configuration holds only the reference `$[env:OAK_VALIDATOR_AUTH_TOKEN]`.
  It is never a `-D` option (`EXTRA_JAVA_OPTS` with `-Doak.validator.auth.token` is refused), never in the
  launch record and never printed. The launch record names its source (`OAK_VALIDATOR_AUTH=file|environment`)
  and the file; `member.sh` restarts a member from that source and refuses a cluster launched without a token.
- Scripts call validators through `oak_vcurl` (`lifecycle/lib/validator-auth.sh`), which hands curl the
  header from a 0600 config file (`~/.config/oak-chain/validator-auth.curlrc`), so the token is not on a
  command line either. The `oak-chain` CLI, the consensus harness and the federation tools read the same
  token (`src/validator-auth.mjs`).
- Validators compare the header with the token itself (`Authorization: <token>`); that is what the scripts
  send. The OPS proxy sends `Authorization: Bearer <token>`, which validators accept once their jar takes
  the Bearer form; until then its calls to guarded routes get 401.
- Read the token for a manual call: `curl -H "Authorization: $(cat ~/.config/oak-chain/validator-auth-token)" ...`,
  or source `lifecycle/lib/validator-auth.sh`, run `oak_auth_load` and use `oak_vcurl`.

## OPS Proxy Environment Overrides

- `OPS_EDGE_WORKER_DIR` (default: `<OAK>/oak-chain-edge-worker`)
- `OPS_DASHBOARD_DIR` (legacy compatibility alias for `OPS_EDGE_WORKER_DIR`)
- `OPS_PROXY_MODE` (default: `proxy`)
- `OPS_PROXY_UPSTREAM` (default: `http://127.0.0.1:8090`)
- `OPS_PROXY_PORT` (default: `8787`)
- `OAK_BLOB_*` (default: file store under `CLUSTER_RUNTIME_ROOT/blobs`; see [Blob storage](#blob-storage))
- `OAK_VALIDATOR_AUTH_TOKEN` / `OAK_VALIDATOR_AUTH_TOKEN_FILE` (default: token file
  `~/.config/oak-chain/validator-auth-token`, created on first launch; see [Validator API token](#validator-api-token))
- `ENABLE_WATCHDOG` (default: `true`)
- `WATCHDOG_INTERVAL_SECONDS` (default: `5`)
- `CLUSTER_RUNTIME_ROOT` (default: `$HOME/oak-chain`)
- `OAK_CLUSTER_NAME` (default: `single-cluster`)
- `OAK_VALIDATOR_HTTP_BASE_PORT` (default: `8090`)
- `OAK_VALIDATOR_HTTP_PORT_STEP` (default: `2`)
- `AERON_CLUSTER_BASE_PORT` (default: `9000`)
- `AERON_DIR_BASE` (default: `$CLUSTER_RUNTIME_ROOT/validator-N/aeron-media`)
- `AERON_GLOBAL_TMP_CLEANUP` (default: `false`; keep it false for `3x2`)
- `OAK_CONSENSUS_JAR` (absolute path of the consensus jar every member runs; default: the workspace jar `jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar`, copied read-only to `<root>/jars/oak-segment-consensus-<source revision>-<sha256 prefix>.jar` with a `.provenance` sidecar when the jar is stamped, so a later build never changes what running members run; recorded with its sha256 in the launch record)
- `FED_3X2_ROOT` (federation topology root, default `$HOME/oak-chain-federation/3x2`; never at or under `$HOME/oak-chain`)
- `FED_3X2_B_GC` (federation cluster B only: `test` or `OAK_GC_<NAME>=<value>` settings; recorded in B's launch record. Set the same value when restarting a B member with `member.sh` under `config/fed-3x2-cluster-b.env`: `member.sh` refuses `OAK_GC_*` that differ from the record)
- The validator configuration variables of [Validator configuration](#validator-configuration); the sharding, federation, GC, queue-limit (`OAK_CONSENSUS_MAX_PENDING_MESSAGES`, `OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS`, `OAK_PROPOSAL_HARD_MAX_PENDING`, `OAK_PROPOSAL_PAYLOAD_SPILL_MAX_BYTES`), durability (`OAK_PROPOSAL_PERSISTENCE_ENABLED`, `OAK_FILESTORE_FLUSH_INTERVAL_MS`) and snapshot (`OAK_CLUSTER_SNAPSHOT_*`) ones are persisted in the launch record
- `EXTRA_JAVA_OPTS` (JVM options only; persisted in the launch record)
- `MONITOR_INTERVAL_SECONDS` (default: `30` for `mock-scale-staircase-monitor.sh`)
- `MONITOR_TIMEOUT_SECONDS` (default: `0` for `mock-scale-staircase-monitor.sh`, disabled)
- `STALL_SECONDS` (default: `900` for `mock-scale-staircase-monitor.sh`)
- `CONFIRMATION_ATTEMPTS` (default: `3` for `mock-scale-staircase-monitor.sh`)
- `CONFIRMATION_SLEEP_SECONDS` (default: `5` for `mock-scale-staircase-monitor.sh`)
