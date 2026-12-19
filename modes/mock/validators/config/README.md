# Mock Config

Environment templates used by mock-mode validator lifecycle scripts.

- `mock.env`: mock-chain defaults
- `3x2-common.env`: shared 3x2 defaults for both clusters
- `3x2-cluster-a.env`: dual-cluster topology config for cluster A
- `3x2-cluster-b.env`: dual-cluster topology config for cluster B
- the `3x2`/`3x3`/`5x3`/`5x3x3` common files set `OAK_SHARDING_REMOTE_TOKEN=validator` (unless your shell sets it, empty
  to opt out): shard mounts send the shared validator token, which needs a jar with sharding `remote.token`
- every `3x2`/`3x3`/`5x3`/`5x3x3` cluster file sets its shard map as `OAK_SHARDING_LOCAL_PREFIXES` /
  `OAK_SHARDING_REMOTE_ROUTES`, empties `EXTRA_JAVA_OPTS` (JVM options only), and maps `CLUSTER_<A|B|C>_BLOB_AWS_BUCKET` /
  `CLUSTER_<A|B|C>_BLOB_AZURE_CONTAINER` onto `OAK_BLOB_AWS_BUCKET` / `OAK_BLOB_AZURE_CONTAINER`
  (falling back to your shell's value); `start-3x3.sh` / `start-3x2.sh` refuse two clusters on one store
- `fed-3x2-common.env`: enterprise-federation 3x2 defaults: federation root `$FED_3X2_ROOT` (default `$HOME/oak-chain-federation/3x2`; sourcing fails for any root at, under or above `$HOME/oak-chain`), shared directory file, enterprise ids
- `fed-3x2-cluster-a.env`: federation cluster A, enterprise `0xa1…a1`, HTTP 8290 (step 2), Aeron 9800, OPS proxy 8797
- `fed-3x2-cluster-b.env`: federation cluster B, enterprise `0xb2…b2`, HTTP 8390 (step 2), Aeron 10200, OPS proxy 8798
- the federation cluster files take their bucket/container only from `FED_3X2_A_BLOB_*` / `FED_3X2_B_BLOB_*`
  (no fallback to your shell's store, which belongs to the long-lived cluster)

No file here holds blob storage credentials or picks the backend: without `OAK_BLOB_BACKEND` a cluster
uses the file store under its runtime root; a cloud backend and its secrets come from your shell (see
`../README.md`, "Blob storage").

The federation packs set `OAK_FEDERATION_*` (mode `mock`, registry `static`, the shared directory
file, poll 2000 ms, each cluster's enterprise id, mount token `validator`: the shared token) and unset `OAK_SHARDING_*` (the token too) and `OAK_GC_*`: the
committed directory decides ownership and mounts, and only `FED_3X2_B_GC` changes cluster B's GC. The
launcher writes these variables into each member's configuration (`src/validator-config.mjs`;
`../README.md`, "Validator configuration"). Their ports avoid the long-lived cluster (8090-8095, 8787, 9000-9206), the
3x2 sharding pack and 8080/8081/8088/8099, but reuse cluster C's ports in the
3x3 and 5x3x3 packs (8290, 9800): do not run them together (start-fed-3x2.sh refuses ports held by
another root).

These files are local development seeds and should be copied to local overrides for machine-specific values.
