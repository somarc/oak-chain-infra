# Validator Troubleshooting

## Validator configuration

The launchers write each validator's settings to `<store>/config/<PID>.cfg.json` (`src/validator-config.mjs`;
`README.md`, "Validator configuration"). `oak-chain config show` (or `config changed`) prints what a
running validator uses.

- `EXTRA_JAVA_OPTS carries validator settings, which the validator no longer reads from -D options`:
  each listed option names the variable to export instead (`-Doak.sharding.local.prefixes` →
  `OAK_SHARDING_LOCAL_PREFIXES`, `-Doak.gc.tail.interval.ms` → `OAK_GC_TAIL_INTERVAL_MS`, …). Keep only
  JVM options in `EXTRA_JAVA_OPTS`. A launch record written before this change may still hold such
  options: relaunch the cluster with `start-cluster.sh` rather than restarting one member.
- `Validator configuration: OAK_… must be …`: a variable has a value of the wrong type; fix it in your
  shell or config pack.
- `Validator settings are no longer read from -D options: [...]` in a validator log: the validator was
  started outside these launchers with a removed `-D` option; move it to the `--config` files.
- `member.sh`: `OAK_SHARDING_…` / `OAK_FEDERATION_…` / `OAK_GC_… in your environment, but this cluster was
  launched with …`: a member must run its peers' configuration. Unset the variable (the recorded value is
  used) or relaunch the whole cluster.

## Blob storage

Validators store binaries in `<runtime root>/blobs` or a cloud bucket/container (`lib/blob-storage.sh`;
profiles in `README.md`, "Blob storage"). The lifecycle scripts check the settings before anything is
stopped, wiped or launched, and name variables only, never a secret value.

- `Validator blob storage is not configured. Missing: …`: export the named variables in your
  shell (or the gitignored workspace `.env.local`) and rerun. Unset `OAK_BLOB_BACKEND` for the
  file store.
- `OAK_BLOB_FILE_PATH must be an absolute path …`: give an absolute directory, or unset it for
  `<runtime root>/blobs`.
- `OAK_BLOB_AWS_ACCESS_KEY_ID and OAK_BLOB_AWS_SECRET_ACCESS_KEY go together`: set both, or
  neither to use the AWS SDK chain (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` /
  `AWS_SESSION_TOKEN` / `AWS_PROFILE`).
- `Refusing JVM option -D…secret…=…`: a credential was put into `EXTRA_JAVA_OPTS`, where `ps`
  and the launch record would show it. Export the matching environment variable instead.
- `… resolve to the same blob store`: clusters that run side by side (3x2, 3x3, 5x3, 5x3x3,
  federation 3x2) need their own directory or bucket/container. File store: unset
  `OAK_BLOB_FILE_PATH`. Cloud store: set the per-cluster override the message points to
  (`CLUSTER_<A|B|C>_BLOB_*`, `FED_3X2_<A|B>_BLOB_*`).
- `member.sh`: `OAK_BLOB_… in your environment, but this cluster was launched with …`: the
  launch record names the store the running members use. Unset the variable (the recorded value
  is used) or relaunch the whole cluster. Credentials are never recorded and always come from
  your environment.
- `start-cluster.sh`: `This cluster was launched with OAK_BLOB_…; this start would use …`: the
  validator stores of that root reference blobs in the recorded store. Export the recorded value,
  or start with `--fresh` (wipes the validator stores, not `<root>/blobs` or the bucket). A cluster
  launched on a bucket now started without `OAK_BLOB_BACKEND` lands here: the default is the file store.
- A cluster launched before cloud blob storage has no `OAK_BLOB_BACKEND` in its launch record and
  its members ran the older runtime; binaries committed then are not in the bucket.
  `start-cluster.sh` warns about it. Relaunch the whole cluster (`--fresh` for a clean start)
  rather than restarting single members.
- Validators start but writes with binaries fail: check `monitoring/triage-validator-logs.sh`
  (`blob` column: S3/Azure exceptions, `NoSuchBucket`, `AccessDenied`, `AuthenticationFailed`)
  and that the bucket/container exists in the region or account you configured.

## 3x2 Local Sharding: Aeron Collision Findings

The first local `3x2` sharding proof on `2026-03-22` exposed two separate
collision classes.

### 1. MediaDriver directory collision

Symptom:

- cluster A starts
- cluster B startup then destabilizes or kills cluster A
- validator logs mention stale MediaDriver directories under the default temp
  path, for example `/var/folders/.../aeron-mhess-0-driver`

What this means:

- default Aeron MediaDriver directory naming is only node-id scoped
- that is safe for one local cluster
- it is not safe for two separate local clusters on the same host

Operational rule:

- local multi-cluster runs must set Aeron directory isolation explicitly
- infra-side bookkeeping paths alone are not enough; the JVM must set Aeron’s
  real directory base via `aeron.dir`
- `AERON_DIR_BASE` should be unique per cluster, and `AERON_GLOBAL_TMP_CLEANUP`
  should stay `false` for shared-host `3x2` runs

### 2. Aeron transport port collision

Symptom:

- cluster B fails with `Address already in use`
- the failed ports are still the default Aeron ports, such as:
  - `9001`
  - `9101`
  - `9201`

What this means:

- infra may export `AERON_CLUSTER_BASE_PORT=9400`
- current `oak-segment-consensus` runtime still derives live cluster ports from
  the hardcoded `PORT_BASE = 9000` in
  [AeronClusterTopology.java](/Users/mhess/aem/aem-code/OAK/jackrabbit-oak/oak-segment-consensus/src/main/java/org/apache/jackrabbit/oak/segment/consensus/aeron/AeronClusterTopology.java)

Operational rule:

- local `3x2` on one host remains blocked until `jackrabbit-oak` honors a
  configurable Aeron port base end to end
- the cluster configs now surface `AERON_CLUSTER_BASE_PORT`, but it only works
  once the runtime consumes it consistently

## Infra Rules Going Forward

- Keep `AERON_GLOBAL_TMP_CLEANUP=false` for any multi-cluster local topology.
- Use separate:
  - `CLUSTER_RUNTIME_ROOT`
  - `OAK_CLUSTER_NAME`
  - `OAK_VALIDATOR_HTTP_BASE_PORT`
  - `AERON_DIR_BASE`
  - `OPS_PROXY_PORT`
- Do not assume `AERON_CLUSTER_BASE_PORT` alone gives safe single-host
  isolation until the runtime patch lands in `jackrabbit-oak`.

## Evidence Pointers

- cluster A logs:
  - `~/oak-chain/3x2/cluster-a/logs/validator-0.log`
  - `~/oak-chain/3x2/cluster-a/logs/validator-1.log`
  - `~/oak-chain/3x2/cluster-a/logs/validator-2.log`
- cluster B logs:
  - `~/oak-chain/3x2/cluster-b/logs/validator-0.log`
  - `~/oak-chain/3x2/cluster-b/logs/validator-1.log`
  - `~/oak-chain/3x2/cluster-b/logs/validator-2.log`
- durable memory:
  - [2026-03-22-3x2-media-driver-and-port-collision.md](/Users/mhess/aem/aem-code/OAK/meta/context-spine/sessions/2026-03-22-3x2-media-driver-and-port-collision.md)

## Next Fix

Patch `jackrabbit-oak` so Aeron topology no longer hardcodes `9000` as the
global local port base for every cluster on the same machine.
