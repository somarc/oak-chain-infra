# Sepolia Validators

Validator-only local operations for Oak Chain Sepolia mode.

## Scope

- Starts/stops local `oak-segment-consensus` validator nodes.
- Binaries go to `<runtime root>/blobs`, shared by the validators on this host, or to a cloud
  bucket/container (AWS S3, Cloudflare R2 or Azure Blob) configured from your shell, which validators on
  several hosts need: same contract and profiles as mock mode (`../../mock/validators/README.md`,
  "Blob storage").
- Validators run with an API token: `~/.config/oak-chain/validator-auth-token`, created on first launch,
  or an exported `OAK_VALIDATOR_AUTH_TOKEN` (the same value on every host of the cluster). Same contract as
  mock mode (`../../mock/validators/README.md`, "Validator API token").
- Aeron ingress requires ML-DSA-65 member authentication (`OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65`, the default):
  members apply the replicated log without verifying payment again, so a Sepolia validator refuses to start with
  ingress `off`. The launcher creates each member's `<store>/pq-identity.properties` and
  `$HOME/oak-chain/pq-trusted-keys.txt` when they are missing, from the jar the validators run (`OAK_CONSENSUS_JAR`,
  else the same workspace search, `-standalone` variant included) with the workspace `.env.local` loaded as they load
  it, so a `VALIDATOR_WALLET_PASSPHRASE` kept there seals each identity. It rebuilds that file on each launch from the
  members it starts, all on this host.
- Excludes Sling starter, EDS startup, and SDK build orchestration.

## Key Scripts

- `lifecycle/start-cluster.sh`
  - Launches validator nodes 0/1/2 in background.
  - Optional `--build` compiles `oak-segment-consensus` and any optional validator-side modules present in the current `jackrabbit-oak` branch before launch.
  - Loads `config/sepolia.env` by default (`--config` to override).
  - Requires `OAK_BLOCKCHAIN_RPC_URL` + `OAK_BLOCKCHAIN_CONTRACT_ADDRESS`.
  - Checks the blob storage settings (`OAK_BLOB_BACKEND` and friends, `../../mock/validators/lifecycle/lib/blob-storage.sh`) before launching validators, naming any missing variable.
  - Starts validator failure watchdog by default (`ENABLE_WATCHDOG=true`, `--no-watchdog` to disable).
  - Also starts OPS proxy adapter from `oak-chain-edge-worker`:
    - `OPS_MOCK_MODE=proxy OPS_UPSTREAM_BASE=http://127.0.0.1:8090 node src/ops-api-worker.mjs`
- `lifecycle/stop-cluster.sh`
  - Stops validator nodes 0/1/2 and OPS proxy using PID files.
  - Stops validator failure watchdog.
- `lifecycle/status-cluster.sh`
  - Checks validator `/health` endpoints (including each member's `blobStoreType`) and OPS proxy `/ops/v1/overview`.
  - Includes watchdog status.
- `debug/run-validator-node.sh`
  - Runs one validator node directly for focused debugging.
- `../../mock/validators/monitoring/validator-failure-watchdog.sh` (shared with mock; the sepolia lifecycle scripts export `LIFECYCLE_DIR` so it calls this mode's `status-cluster.sh`)
  - Polls validator health and captures post-mortem bundles when a validator transitions from UP to DOWN.
  - Post-mortem output path:
    - `~/oak-chain/postmortem/validator-<node>-<timestamp>/`
  - Captures status/API/process evidence and recent logs to preserve root-cause clues.
- `../../mock/validators/monitoring/triage-validator-logs.sh` (shared with mock)
  - Fast forensic summary across validator logs (blob store failures, standby mismatch loop, Aeron retries, rate-limit pressure, queue stress, fatal/exception events).
  - Writes a timestamped report to:
    - `~/oak-chain/logs/validator-triage-<timestamp>.txt`
  - Useful right after load tests or cluster incidents.

## Config

- `config/sepolia.env`
- `config/sepolia.env.example`
- No config file holds blob storage settings or credentials; export them in your shell.

## Smoke Validation

- `tests/validator-api-smoke.sh`

## OPS Proxy Environment Overrides

- `OPS_EDGE_WORKER_DIR` (default: `<OAK>/oak-chain-edge-worker`)
- `OPS_DASHBOARD_DIR` (legacy compatibility alias for `OPS_EDGE_WORKER_DIR`)
- `OPS_PROXY_MODE` (default: `proxy`)
- `OPS_PROXY_UPSTREAM` (default: `http://127.0.0.1:8090`)
- `OPS_PROXY_PORT` (default: `8787`)
- `OAK_BLOB_*` (required; AWS S3 / Cloudflare R2 / Azure Blob profiles in `../../mock/validators/README.md`)
- `ENABLE_WATCHDOG` (default: `true`)
- `WATCHDOG_INTERVAL_SECONDS` (default: `5`)
