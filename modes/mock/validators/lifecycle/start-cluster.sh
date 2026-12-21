#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/root-guard.sh
source "$SCRIPT_DIR/lib/root-guard.sh"
# shellcheck source=lib/launch-record.sh
source "$SCRIPT_DIR/lib/launch-record.sh"
# shellcheck source=lib/blob-storage.sh
source "$SCRIPT_DIR/lib/blob-storage.sh"
# shellcheck source=lib/validator-auth.sh
source "$SCRIPT_DIR/lib/validator-auth.sh"
# shellcheck source=lib/detach.sh
source "$SCRIPT_DIR/lib/detach.sh"
# shellcheck source=lib/java-runtime.sh
source "$SCRIPT_DIR/lib/java-runtime.sh"
# shellcheck source=lib/ingress-auth.sh
source "$SCRIPT_DIR/lib/ingress-auth.sh"
export OAK_BLOCKCHAIN_MODE="${OAK_BLOCKCHAIN_MODE:-mock}"
export OAK_RATE_LIMIT_ENABLED="${OAK_RATE_LIMIT_ENABLED:-false}"
export OAK_CLUSTER_ENV="${OAK_CLUSTER_ENV:-test}"
export OAK_CLUSTER_SESSION_TIMEOUT_SECONDS="${OAK_CLUSTER_SESSION_TIMEOUT_SECONDS:-30}"
VALIDATOR_SCRIPT="$SCRIPT_DIR/../debug/run-validator-node.sh"
CLUSTER_NAME="${OAK_CLUSTER_NAME:-single-cluster}"
CLUSTER_RUNTIME_ROOT="${CLUSTER_RUNTIME_ROOT:-$HOME/oak-chain}"
PID_DIR="${PID_DIR:-$CLUSTER_RUNTIME_ROOT/pids}"
LOG_DIR="${LOG_DIR:-$CLUSTER_RUNTIME_ROOT/logs}"
OAK_ROOT="$(cd "$SCRIPT_DIR/../../../../.." && pwd)"
# Preferred location: dedicated edge worker repo. Keep OPS_DASHBOARD_DIR as fallback for compatibility.
OPS_EDGE_WORKER_DIR="${OPS_EDGE_WORKER_DIR:-$OAK_ROOT/oak-chain-edge-worker}"
if [ -n "${OPS_DASHBOARD_DIR:-}" ] && [ "${OPS_DASHBOARD_DIR:-}" != "$OPS_EDGE_WORKER_DIR" ]; then
  OPS_EDGE_WORKER_DIR="$OPS_DASHBOARD_DIR"
fi
OPS_PROXY_PID_FILE="$PID_DIR/ops-proxy.pid"
OPS_PROXY_LOG_FILE="$LOG_DIR/start-ops-proxy.log"
VALIDATOR_HTTP_BASE_PORT="${OAK_VALIDATOR_HTTP_BASE_PORT:-8090}"
VALIDATOR_HTTP_PORT_STEP="${OAK_VALIDATOR_HTTP_PORT_STEP:-2}"
VALIDATOR_PROCESS_MATCH="${VALIDATOR_PROCESS_MATCH:-$CLUSTER_RUNTIME_ROOT/validator-}"
ODD_HTTP_BASE_PORT=$((VALIDATOR_HTTP_BASE_PORT + 1))
if [ "${OPS_PROXY_PORT:-}" = "" ]; then
  OPS_PROXY_PORT=8787
fi
if [ "${OPS_PROXY_UPSTREAM:-}" = "" ]; then
  OPS_PROXY_UPSTREAM="http://127.0.0.1:${VALIDATOR_HTTP_BASE_PORT}"
fi
OPS_PROXY_PORT="${OPS_PROXY_PORT:-8787}"
OPS_PROXY_MODE="${OPS_PROXY_MODE:-proxy}"
WAIT_SECONDS="${WAIT_SECONDS:-45}"
ENABLE_WATCHDOG="${ENABLE_WATCHDOG:-true}"
ENABLE_LOAD_OBSERVER="${ENABLE_LOAD_OBSERVER:-true}"
RESET_CLUSTER_TEST_LOGS="${RESET_CLUSTER_TEST_LOGS:-true}"
CLUSTER_SIZE="${OAK_CLUSTER_SIZE:-3}"
CLUSTER_WALLET_FILE="${CLUSTER_WALLET_FILE:-$CLUSTER_RUNTIME_ROOT/cluster-keystore.properties}"
AERON_CLUSTER_BASE_PORT="${AERON_CLUSTER_BASE_PORT:-9000}"
AERON_GLOBAL_TMP_CLEANUP="${AERON_GLOBAL_TMP_CLEANUP:-false}"
NODES=()
HTTP_PORTS=()

mkdir -p "$PID_DIR" "$LOG_DIR"
export OAK_ROOT

resolved_aeron_dir_base() {
  if [ -n "${AERON_DIR_BASE:-}" ]; then
    echo "${AERON_DIR_BASE%/}"
    return
  fi
  if [ -n "${AERON_RAMDISK_ROOT:-}" ]; then
    echo "${AERON_RAMDISK_ROOT%/}/${CLUSTER_NAME}/aeron-media"
  fi
}

validator_reactor_modules() {
  local jr_oak_dir="$1"
  local modules="oak-segment-consensus"
  if [ -f "$jr_oak_dir/oak-segment-agentic/pom.xml" ] && \
     [ -f "$jr_oak_dir/pom.xml" ] && \
     grep -q '<module>oak-segment-agentic</module>' "$jr_oak_dir/pom.xml"; then
    modules="${modules},oak-segment-agentic"
  fi
  echo "$modules"
}

usage() {
  cat <<EOF
Usage: $(basename "$0") [--fresh] [--build] [--cluster-size 3|5] [--reset-cluster-wallet] [--no-caffeinate] [--wait-seconds N]

Options:
  --fresh            Stop validators/proxy, wipe validator runtime state, clean Aeron dirs, then start clean.
  --build            Build oak-segment-consensus and optional validator-side modules present in the current branch.
  --cluster-size N   Aeron member count for mock cluster (3 or 5). Default: $CLUSTER_SIZE.
  --reset-cluster-wallet  Delete and regenerate cluster wallet before startup.
  --no-caffeinate    Do not start sleep prevention.
  --wait-seconds N   Readiness wait timeout (default: $WAIT_SECONDS).
  --no-watchdog      Disable validator failure watchdog auto-start.
  --no-load-observer Disable load bottleneck observer auto-start.

Environment:
  RESET_CLUSTER_TEST_LOGS      true|false reset active runtime logs during --fresh preflight (default: $RESET_CLUSTER_TEST_LOGS)
  OAK_BLOB_BACKEND           file (default), aws (AWS S3, Cloudflare R2, S3-compatible) or azure. Every member shares
                             one store; secrets come from your shell environment only (lib/blob-storage.sh)
  OAK_BLOB_FILE_PATH         file store directory (default: $CLUSTER_RUNTIME_ROOT/blobs; members on this host only)
  OAK_BLOB_AWS_BUCKET / OAK_BLOB_AWS_REGION / OAK_BLOB_AWS_ENDPOINT / OAK_BLOB_AWS_ACCESS_KEY_ID / OAK_BLOB_AWS_SECRET_ACCESS_KEY
  OAK_BLOB_AZURE_CONNECTION_STRING / OAK_BLOB_AZURE_CONTAINER
  CLUSTER_RUNTIME_ROOT       Root directory for stores/logs/pids (default: $CLUSTER_RUNTIME_ROOT)
  OAK_CLUSTER_NAME           Logical cluster label used by status output and 3x2 packs (default: $CLUSTER_NAME)
  OAK_VALIDATOR_HTTP_BASE_PORT Base HTTP port for validator-0 (default: $VALIDATOR_HTTP_BASE_PORT)
  OAK_VALIDATOR_HTTP_PORT_STEP Port step between validators (default: $VALIDATOR_HTTP_PORT_STEP)
  AERON_CLUSTER_BASE_PORT    Base Aeron cluster port block (default: $AERON_CLUSTER_BASE_PORT)
  AERON_DIR_BASE             Base Aeron directory path for per-node MediaDriver dirs (default: $CLUSTER_RUNTIME_ROOT/validator-N/aeron-media)
  AERON_RAMDISK_ROOT         Optional ramdisk root for derived Aeron dirs (example: /Volumes/OakAeron)
  AERON_GLOBAL_TMP_CLEANUP   true|false aggressive global /tmp Aeron cleanup (default: $AERON_GLOBAL_TMP_CLEANUP)
  OAK_PROPOSAL_BATCH_MAX                Queue sender batch max
  OAK_PROPOSAL_FINALIZATION_CHUNK_SIZE  Finalization chunk size
  OAK_PROPOSAL_FINALIZATION_CHUNK_DELAY_MS Delay between finalization chunks in ms (default 0)
  OAK_PROPOSAL_PERSISTENCE_ENABLED      true|false queue durability persistence
  OAK_PROPOSAL_PERSISTENCE_FLUSH_MS     Proposal queue persistence flush interval ms
  OAK_PROPOSAL_PERSISTENCE_FLUSH_BATCH  Proposal queue persistence flush batch size
  OAK_CONSENSUS_MAX_PENDING_MESSAGES    Backpressure pending cap
  OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS Backpressure timeout ms
  OAK_ADMISSION_ENVELOPE                both (default) or required: refuse writes and deletes without a signed envelope
  OAK_RATE_LIMIT_ENABLED                true|false HTTP rate limiting (default false in mock mode).
  OAK_CONSENSUS_JAR                     Absolute path of the consensus jar every member runs (default: the workspace jar,
                                        copied read-only to <root>/jars and pinned).
  OAK_JAVA_HOME                         JDK every member runs (default: the java on PATH); recorded, so member restarts reuse it.
  OAK_MIXED_MEMBER, OAK_MIXED_MEMBER_MODE, OAK_MIXED_MEMBER_RPC_URL, OAK_MIXED_MEMBER_CONTRACT_ADDRESS
                                        One member in another payment mode (with --fresh, loopback RPC only;
                                        campaign q4-mixed-payment-mode). Recorded for member restarts.
  OAK_CONSENSUS_INGRESS_AUTH            off or ml-dsa-65: Aeron ingress admits only members proving their ML-DSA-65
                                        identity; missing identities and the trusted keys file are created from the jar.
                                        Default off; ml-dsa-65, and required, when a member runs local or sepolia.
  OAK_SHARDING_LOCAL_PREFIXES / OAK_SHARDING_REMOTE_ROUTES   Wallet prefixes this cluster owns (turns sharding on) and
                                        the routes to the others (the multi-cluster config packs set them)
  OAK_SHARDING_REMOTE_TOKEN=validator   Remote shard mounts send the shared validator token (needs sharding remote.token)
  OAK_FEDERATION_MOUNT_TOKEN=validator  Federation mounts send it to the other enterprises (needs federation mount.token)
  OAK_FEDERATION_ENTERPRISE_ID / _MODE / _REGISTRY / _DIRECTORY_FILE / _POLL_MS / _RPC_URL   Enterprise federation
  OAK_GC_ENABLED / _TAIL_INTERVAL_MS / _FULL_INTERVAL_MS / _RETAINED_GENERATIONS / _FORCE_TIMEOUT_SECONDS /
  OAK_GC_ESTIMATION_SIZE_DELTA_BYTES / _MEMORY_THRESHOLD_PERCENT   Segment GC of every member
  OAK_GC_BINARY_ENABLED / _INTERVAL_MS / _GRACE_MS / _DELETE_DELAY_MS   Binary GC of every member
  EXTRA_JAVA_OPTS                       JVM options only (heap, aeron.*, oak.log.*, oak.gc.backoff, JDWP). Validator
                                        settings are written to each member's <store>/config (src/validator-config.mjs);
                                        a validator -D option here is refused. Sharding, federation and GC variables and
                                        EXTRA_JAVA_OPTS are recorded, so member restarts reuse them.
EOF
}

FRESH=false
NO_CAFFEINATE=false
RESET_CLUSTER_WALLET=false
BUILD_ON_START=false
while (($# > 0)); do
  case "$1" in
    --fresh) FRESH=true ;;
    --build) BUILD_ON_START=true ;;
    --cluster-size)
      shift
      if [ -z "${1:-}" ] || { [ "$1" != "3" ] && [ "$1" != "5" ]; }; then
        echo "Invalid --cluster-size value (use 3 or 5)"
        usage
        exit 1
      fi
      CLUSTER_SIZE="$1"
      ;;
    --no-caffeinate) NO_CAFFEINATE=true ;;
    --no-watchdog) ENABLE_WATCHDOG=false ;;
    --no-load-observer) ENABLE_LOAD_OBSERVER=false ;;
    --wait-seconds)
      shift
      if [ -z "${1:-}" ] || ! [[ "$1" =~ ^[0-9]+$ ]]; then
        echo "Invalid --wait-seconds value"
        usage
        exit 1
      fi
      WAIT_SECONDS="$1"
      ;;
    --reset-cluster-wallet) RESET_CLUSTER_WALLET=true ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1"; usage; exit 1 ;;
  esac
  shift
done

if [ "$CLUSTER_SIZE" != "3" ] && [ "$CLUSTER_SIZE" != "5" ]; then
  echo "Invalid OAK_CLUSTER_SIZE=$CLUSTER_SIZE (expected 3 or 5)"
  exit 1
fi

# Blob storage: checked before anything is stopped, wiped or launched. Without OAK_BLOB_BACKEND the
# validators share $CLUSTER_RUNTIME_ROOT/blobs. The validators inherit the OAK_BLOB_* / AWS_*
# environment; secrets are never passed as -D options.
oak_blob_default_local "$CLUSTER_RUNTIME_ROOT"
if ! oak_blob_require || ! oak_blob_refuse_secret_java_opts "${EXTRA_JAVA_OPTS:-}"; then
  exit 1
fi
echo "• Blob storage: $(oak_blob_describe)"

# Validator API token (lib/validator-auth.sh): every validator and the OPS proxy get the same token through the
# environment, never as a -D option.
if ! oak_auth_ensure || ! oak_auth_refuse_token_java_opts "${EXTRA_JAVA_OPTS:-}"; then
  exit 1
fi
echo "• Validator auth: token from $(oak_auth_describe)"

# Validator settings are no longer -D options: refuse EXTRA_JAVA_OPTS that carries one before anything is
# stopped or launched, naming the variable to use instead (src/validator-config.mjs).
if ! node "$SCRIPT_DIR/../../../../src/validator-config.mjs" check-java-opts "${EXTRA_JAVA_OPTS:-}"; then
  exit 1
fi

# The validator stores of this root reference blobs in the store the cluster was launched with
# (its launch record). Refuse to relaunch them against another bucket/container: their binaries
# would be missing. --fresh wipes the stores (not the bucket), so it may switch stores.
require_blob_store_matches_record() {
  local record="$PID_DIR/cluster-launch.env" pair key recorded current
  [ "$FRESH" = "true" ] && return 0
  [ -f "$record" ] || return 0
  if ! oak_launch_record_get "$record" OAK_BLOB_BACKEND >/dev/null; then
    echo "⚠️  $record predates cloud blob storage: binaries committed earlier under $CLUSTER_RUNTIME_ROOT"
    echo "   are not in $(oak_blob_store_name); new binaries go there. Use --fresh for a clean start."
    return 0
  fi
  while IFS= read -r pair; do
    key="${pair%%=*}"
    current="${pair#*=}"
    recorded="$(oak_launch_record_get "$record" "$key" || true)"
    [ "$recorded" = "$current" ] && continue
    echo "❌ This cluster was launched with $key=${recorded:-<unset>}; this start would use $key=${current:-<unset>}."
    echo "   Its stores reference blobs in the recorded store. Export the recorded value, or start with"
    echo "   --fresh (wipes the validator stores, not the bucket)."
    return 1
  done <<EOF
$(oak_blob_record_pairs)
EOF
  return 0
}
if ! require_blob_store_matches_record; then
  exit 1
fi

# OAK_CONSENSUS_JAR: every member runs this exact jar (debug/run-validator-node.sh). Its sha256 is
# taken once here, passed to every member and kept in the launch record, so a member never runs a
# jar rebuilt in place after the launch.
if [ -n "${OAK_CONSENSUS_JAR:-}" ]; then
  case "$OAK_CONSENSUS_JAR" in
    /*) ;;
    *) echo "❌ OAK_CONSENSUS_JAR must be an absolute path: $OAK_CONSENSUS_JAR"; exit 1 ;;
  esac
  if [ ! -f "$OAK_CONSENSUS_JAR" ]; then
    echo "❌ OAK_CONSENSUS_JAR does not exist: $OAK_CONSENSUS_JAR"
    exit 1
  fi
  if [ "$BUILD_ON_START" = "true" ]; then
    echo "❌ --build builds the workspace jar, which OAK_CONSENSUS_JAR overrides; build that jar yourself."
    exit 1
  fi
  jar_sha256="$( (shasum -a 256 "$OAK_CONSENSUS_JAR" 2>/dev/null || sha256sum "$OAK_CONSENSUS_JAR") | awk '{print $1}')"
  if [ -n "${OAK_CONSENSUS_JAR_SHA256:-}" ] && [ "$OAK_CONSENSUS_JAR_SHA256" != "$jar_sha256" ]; then
    echo "❌ OAK_CONSENSUS_JAR_SHA256=$OAK_CONSENSUS_JAR_SHA256 but $OAK_CONSENSUS_JAR hashes to $jar_sha256"
    exit 1
  fi
  export OAK_CONSENSUS_JAR
  export OAK_CONSENSUS_JAR_SHA256="$jar_sha256"
  echo "• Consensus JAR override: $OAK_CONSENSUS_JAR (sha256 $OAK_CONSENSUS_JAR_SHA256)"
fi
# The JDK every member runs (lib/java-runtime.sh): resolved once and recorded, so a member restarted
# later runs it too. When java.home cannot be read, members run the java on PATH, unrecorded.
if [ -n "${OAK_JAVA_HOME:-}" ] && [ ! -x "$OAK_JAVA_HOME/bin/java" ]; then
  echo "❌ OAK_JAVA_HOME has no bin/java: $OAK_JAVA_HOME"
  exit 1
fi
if [ -z "${OAK_JAVA_HOME:-}" ]; then
  OAK_JAVA_HOME="$(oak_java_default_home)"
fi
OAK_JAVA_HOME="$(oak_java_resolve_home)"
if [ -n "$OAK_JAVA_HOME" ] && [ -x "$OAK_JAVA_HOME/bin/java" ]; then
  export OAK_JAVA_HOME
  echo "• Java: $(oak_java_version "$OAK_JAVA_HOME") ($OAK_JAVA_HOME)"
else
  unset OAK_JAVA_HOME
  echo "• Java: java on PATH (java.home unknown; not recorded)"
fi
java_major="$(oak_java_major "$(oak_java_version "${OAK_JAVA_HOME:-/nonexistent}")")"
if [ "$java_major" != "$OAK_JAVA_MAJOR" ]; then
  if [ "${OAK_JAVA_ANY:-0}" != 1 ]; then
    echo "❌ Members run JDK $OAK_JAVA_MAJOR, the release the product's CI tests, not ${java_major:-an unknown JDK}."
    echo "   Install JDK $OAK_JAVA_MAJOR or point OAK_JAVA_HOME at one. OAK_JAVA_ANY=1 runs another JDK for an experiment."
    exit 1
  fi
  echo "⚠️  OAK_JAVA_ANY=1: members run JDK ${java_major:-unknown}, not $OAK_JAVA_MAJOR, which CI does not test."
fi

# Aeron ingress authentication (oak-segment-consensus IngressAuth): off, or ml-dsa-65 with each member's
# identity in its store and every member trusting $CLUSTER_RUNTIME_ROOT/pq-trusted-keys.txt.
# A chain-backed validator (local, sepolia) refuses to start without ml-dsa-65, and every member needs the same
# mode and keys, so a cluster with one such member (its own mode or OAK_MIXED_MEMBER_MODE) defaults to ml-dsa-65.
# Modes are compared as the validator reads them (oak_chain_backed_mode: case and surrounding blanks ignored).
chain_mode=""
for mode in "$OAK_BLOCKCHAIN_MODE" "${OAK_MIXED_MEMBER:+${OAK_MIXED_MEMBER_MODE:-}}"; do
  if oak_chain_backed_mode "$mode"; then chain_mode="$mode"; fi
done
[ -z "$chain_mode" ] || : "${OAK_CONSENSUS_INGRESS_AUTH:=ml-dsa-65}"
case "${OAK_CONSENSUS_INGRESS_AUTH:=off}" in
  off | ml-dsa-65) export OAK_CONSENSUS_INGRESS_AUTH ;;
  *) echo "❌ OAK_CONSENSUS_INGRESS_AUTH must be off or ml-dsa-65, not $OAK_CONSENSUS_INGRESS_AUTH"; exit 1 ;;
esac
if [ -n "$chain_mode" ] && [ "$OAK_CONSENSUS_INGRESS_AUTH" != "ml-dsa-65" ]; then
  echo "❌ Payment mode $chain_mode needs OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65: its validators refuse to start with ingress off"
  exit 1
fi
export OAK_CLUSTER_SIZE="$CLUSTER_SIZE"

if [ "$CLUSTER_SIZE" = "5" ]; then
  NODES=(0 1 2 3 4)
else
  NODES=(0 1 2)
fi
for node in "${NODES[@]}"; do
  HTTP_PORTS+=($((VALIDATOR_HTTP_BASE_PORT + (node * VALIDATOR_HTTP_PORT_STEP))))
done

# One member in another payment mode (campaign q4-mixed-payment-mode): OAK_MIXED_MEMBER=<id>,
# OAK_MIXED_MEMBER_MODE (not the cluster's mode), OAK_MIXED_MEMBER_RPC_URL and _CONTRACT_ADDRESS. A store keeps
# the mode it was created in, so only a --fresh launch can give that member an unbound store. The RPC URL must
# be a loopback URL (a local Hardhat node), so it holds no key and can be recorded for member restarts.
if [ -n "${OAK_MIXED_MEMBER:-}" ]; then
  mixed_ok=true
  case " ${NODES[*]} " in *" $OAK_MIXED_MEMBER "*) ;; *) echo "❌ OAK_MIXED_MEMBER=$OAK_MIXED_MEMBER is not a member of this ${CLUSTER_SIZE}-member cluster"; mixed_ok=false ;; esac
  if [ -z "${OAK_MIXED_MEMBER_MODE:-}" ] || [ "${OAK_MIXED_MEMBER_MODE:-}" = "$OAK_BLOCKCHAIN_MODE" ]; then
    echo "❌ OAK_MIXED_MEMBER_MODE must name another payment mode than the cluster's ($OAK_BLOCKCHAIN_MODE)"; mixed_ok=false
  fi
  if [ "$FRESH" != "true" ]; then
    echo "❌ A mixed-mode launch needs --fresh: an existing store stays bound to the mode it was created in"; mixed_ok=false
  fi
  case "${OAK_MIXED_MEMBER_RPC_URL:-}" in
    http://127.0.0.1:[0-9]*|http://localhost:[0-9]*) ;;
    *) echo "❌ OAK_MIXED_MEMBER_RPC_URL must be a loopback http://127.0.0.1:<port> URL (a local Hardhat node)"; mixed_ok=false ;;
  esac
  if ! [[ "${OAK_MIXED_MEMBER_CONTRACT_ADDRESS:-}" =~ ^0x[0-9a-fA-F]{40}$ ]]; then
    echo "❌ OAK_MIXED_MEMBER_CONTRACT_ADDRESS must be the deployed payment contract (0x + 40 hex)"; mixed_ok=false
  fi
  [ "$mixed_ok" = "true" ] || exit 1
  export OAK_MIXED_MEMBER OAK_MIXED_MEMBER_MODE OAK_MIXED_MEMBER_RPC_URL OAK_MIXED_MEMBER_CONTRACT_ADDRESS
  echo "⚠️  Mixed payment mode: validator-$OAK_MIXED_MEMBER runs in mode $OAK_MIXED_MEMBER_MODE, the others in $OAK_BLOCKCHAIN_MODE"
fi

# --fresh is risk class D: it signals, wipes and sweeps ports. Refuse it on the protected live
# root (unless OAK_ALLOW_LIVE_ROOT=1) and whenever a cluster port belongs to another root.
if [ "$FRESH" = "true" ] && ! oak_guard_require_fresh_safe "$CLUSTER_RUNTIME_ROOT" "$PID_DIR" \
    "$CLUSTER_SIZE" "$VALIDATOR_HTTP_BASE_PORT" "$VALIDATOR_HTTP_PORT_STEP" "$AERON_CLUSTER_BASE_PORT"; then
  exit 1
fi

find_validator_processes() {
  local pattern
  if [ -n "$VALIDATOR_PROCESS_MATCH" ]; then
    pattern="oak-segment-consensus.*${VALIDATOR_PROCESS_MATCH}"
  else
    pattern="oak-segment-consensus.*${CLUSTER_RUNTIME_ROOT}"
  fi
  pgrep -f "$pattern" 2>/dev/null || true
}

cluster_wallet_address() {
  if [ -f "$CLUSTER_WALLET_FILE" ]; then
    awk -F'=' '/^walletAddress=/{print $2}' "$CLUSTER_WALLET_FILE" | head -n 1
  fi
}

generate_cluster_wallet() {
  local jar_file="${OAK_CONSENSUS_JAR:-$OAK_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar}"
  if [ ! -f "$jar_file" ]; then
    echo "❌ Cannot generate cluster wallet: missing $jar_file"
    return 1
  fi
  if ! command -v javac >/dev/null 2>&1; then
    echo "❌ Cannot generate cluster wallet: javac not found"
    return 1
  fi

  mkdir -p "$(dirname "$CLUSTER_WALLET_FILE")"
  local tmp_dir
  tmp_dir="$(mktemp -d)"
  cat > "$tmp_dir/ClusterWalletBootstrap.java" <<'JAVA'
import org.apache.jackrabbit.oak.segment.consensus.security.EthereumWallet;
public class ClusterWalletBootstrap {
  public static void main(String[] args) throws Exception {
    if (args.length != 1) throw new IllegalArgumentException("Expected keystore path");
    EthereumWallet wallet = new EthereumWallet(args[0]);
    System.out.println(wallet.getWalletAddress());
  }
}
JAVA
  javac -cp "$jar_file" "$tmp_dir/ClusterWalletBootstrap.java"
  local wallet_addr
  wallet_addr="$(java -cp "$jar_file:$tmp_dir" ClusterWalletBootstrap "$CLUSTER_WALLET_FILE" | tail -n 1 || true)"
  rm -rf "$tmp_dir"

  if [ -z "$wallet_addr" ] || [ ! -f "$CLUSTER_WALLET_FILE" ]; then
    echo "❌ Failed to generate cluster wallet"
    return 1
  fi
  echo "✅ Cluster wallet generated: $wallet_addr"
  echo "   Keystore: $CLUSTER_WALLET_FILE"
}

ensure_cluster_wallet() {
  if [ "$RESET_CLUSTER_WALLET" = "true" ] && [ -f "$CLUSTER_WALLET_FILE" ]; then
    echo "• Resetting cluster wallet"
    rm -f "$CLUSTER_WALLET_FILE"
  fi

  local wallet_addr
  wallet_addr="$(cluster_wallet_address)"
  if [ -n "$wallet_addr" ]; then
    echo "• Cluster wallet ready: $wallet_addr"
    return 0
  fi

  echo "• No cluster wallet found at $CLUSTER_WALLET_FILE"
  if [ -t 0 ]; then
    printf "  Generate new cluster wallet now? [Y/n] "
    read -r ans || true
    ans="${ans:-Y}"
    case "$ans" in
      y|Y|yes|YES) ;;
      n|N|no|NO)
        echo "  Skipping explicit cluster wallet generation; node wallet fallback will be used."
        return 0
        ;;
      *) ;;
    esac
  fi

  generate_cluster_wallet
}

is_pid_alive() {
  local pid="$1"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

cleanup_stale_pid_file() {
  local pid_file="$1"
  if [ ! -f "$pid_file" ]; then
    return 0
  fi
  local pid
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  if ! is_pid_alive "$pid"; then
    rm -f "$pid_file"
  fi
}

# Only listeners that belong to this runtime root are killed; others are reported and skipped.
kill_ports() {
  oak_guard_kill_owned_ports "$CLUSTER_RUNTIME_ROOT" "$PID_DIR" "$@"
}

cleanup_aeron_runtime() {
  local username
  local custom_aeron_dir_base
  local cleaned_count=0
  username="$(whoami)"
  custom_aeron_dir_base="$(resolved_aeron_dir_base)"
  echo "• Cleaning Aeron runtime directories"
  for node in "${NODES[@]}"; do
    local path
    path="$CLUSTER_RUNTIME_ROOT/validator-$node/aeron-cluster-node-$node"
    if [ -d "$path" ]; then
      echo "  - Removing: $path"
      rm -rf "$path" 2>/dev/null && cleaned_count=$((cleaned_count + 1)) || true
    fi
    path="$CLUSTER_RUNTIME_ROOT/validator-$node/aeron-cluster-node-$node-driver"
    if [ -d "$path" ]; then
      echo "  - Removing: $path"
      rm -rf "$path" 2>/dev/null || true
    fi
    path="$CLUSTER_RUNTIME_ROOT/validator-$node/aeron-media-driver-$node"
    if [ -d "$path" ]; then
      echo "  - Removing: $path"
      rm -rf "$path" 2>/dev/null || true
    fi
    path="$CLUSTER_RUNTIME_ROOT/validator-$node/aeron-media-$node-driver"
    if [ -d "$path" ]; then
      echo "  - Removing: $path"
      rm -rf "$path" 2>/dev/null || true
    fi
    if [ -n "$custom_aeron_dir_base" ]; then
      path="${custom_aeron_dir_base}-${node}-driver"
      if [ -d "$path" ]; then
        echo "  - Removing: $path"
        rm -rf "$path" 2>/dev/null || true
      fi
      path="${custom_aeron_dir_base}-${node}"
      if [ -d "$path" ]; then
        echo "  - Removing: $path"
        rm -rf "$path" 2>/dev/null || true
      fi
    fi
    path="$CLUSTER_RUNTIME_ROOT/validator-$node/aeron-$username-$node-driver"
    if [ -d "$path" ]; then
      echo "  - Removing: $path"
      rm -rf "$path" 2>/dev/null || true
    fi
  done

  if [ "$AERON_GLOBAL_TMP_CLEANUP" = "true" ]; then
    echo "  - Aggressive global Aeron tmp cleanup enabled"
    for node in "${NODES[@]}"; do
      for path in \
        "/tmp/aeron-${username}-${node}-driver" \
        "/tmp/aeron-${username}-driver-${node}" \
        "/tmp/aeron-cluster-node-${node}"; do
        if [ -d "$path" ]; then
          echo "  - Removing: $path"
          rm -rf "$path" 2>/dev/null || true
        fi
      done
    done

    if [ -d "/var/folders" ]; then
      while IFS= read -r path; do
        if [ -d "$path" ]; then
          echo "  - Removing: $path"
          rm -rf "$path" 2>/dev/null || true
        fi
      done < <(find /var/folders -type d \( \
        -name "aeron-${username}-*-driver" -o \
        -name "aeron-cluster-node-*" \
      \) 2>/dev/null || true)
    fi

    echo "  - Checking for orphaned Aeron directories..."
    while IFS= read -r path; do
      if [ -d "$path" ]; then
        echo "  - Removing orphaned: $path"
        rm -rf "$path" 2>/dev/null || true
      fi
    done < <(find /tmp -maxdepth 1 -type d -name "aeron-*" 2>/dev/null || true)
  fi

  if [ "$cleaned_count" -gt 0 ]; then
    echo "• Cleaned $cleaned_count Aeron cluster directory(ies)"
  fi
}

cleanup_validator_runtime_state() {
  local cleaned_count=0
  echo "• Cleaning validator runtime state"

  for node in "${NODES[@]}"; do
    local store_dir="$CLUSTER_RUNTIME_ROOT/validator-$node"
    local entry
    local removed_any=false

    [ -d "$store_dir" ] || continue

    shopt -s nullglob dotglob
    for entry in "$store_dir"/*; do
      case "$(basename "$entry")" in
        validator-keystore.properties)
          continue
          ;;
      esac

      echo "  - Removing: $entry"
      rm -rf "$entry" 2>/dev/null && cleaned_count=$((cleaned_count + 1)) || true
      removed_any=true
    done
    shopt -u nullglob dotglob

    if [ "$removed_any" = false ]; then
      echo "  - No runtime state under: $store_dir"
    fi
  done

  if [ "$cleaned_count" -gt 0 ]; then
    echo "• Cleaned $cleaned_count validator runtime directory(ies)"
  else
    echo "• No validator runtime state to clean"
  fi
}

reset_active_runtime_logs() {
  [ "$RESET_CLUSTER_TEST_LOGS" = "true" ] || return 0

  echo "• Resetting active runtime logs"

  local paths=(
    "$OPS_PROXY_LOG_FILE"
    "$LOG_DIR/load-bottleneck-observer.log"
    "$LOG_DIR/validator-watchdog.log"
    "$LOG_DIR/validator.log"
  )
  local node
  local path
  local reset_count=0

  for node in "${NODES[@]}"; do
    paths+=(
      "$LOG_DIR/validator-${node}.log"
      "$LOG_DIR/start-validator-${node}.log"
      "$LOG_DIR/rejoin-validator-${node}.log"
    )
  done

  for path in "${paths[@]}"; do
    if [ -f "$path" ]; then
      : > "$path"
      reset_count=$((reset_count + 1))
    fi
  done

  if [ "$reset_count" -gt 0 ]; then
    echo "  - Reset $reset_count log file(s)"
  else
    echo "  - No active runtime logs to reset"
  fi
}

preflight_cleanup() {
  echo "• Preflight cleanup (pid/port/runtime hygiene)"

  for node in "${NODES[@]}"; do
    cleanup_stale_pid_file "$PID_DIR/validator-${node}.pid"
  done
  cleanup_stale_pid_file "$OPS_PROXY_PID_FILE"
  cleanup_stale_pid_file "$PID_DIR/caffeinate.pid"

  local java_pids
  java_pids="$(find_validator_processes)"
  if [ -n "$java_pids" ]; then
    echo "• Found validator processes: $java_pids"
    echo "  -> Sending TERM signal..."
    echo "$java_pids" | xargs kill 2>/dev/null || true
    sleep 3
    java_pids="$(find_validator_processes)"
    if [ -n "$java_pids" ]; then
      echo "  -> Force killing remaining processes: $java_pids"
      echo "$java_pids" | xargs kill -9 2>/dev/null || true
    fi
  fi

  local port_list=("${HTTP_PORTS[@]}")
  for node in "${NODES[@]}"; do
    port_list+=($((ODD_HTTP_BASE_PORT + (node * VALIDATOR_HTTP_PORT_STEP))))
  done
  for node in "${NODES[@]}"; do
    for offset in 0 1 2 3 4 5 6; do
      port_list+=($((AERON_CLUSTER_BASE_PORT + (node * 100) + offset)))
    done
  done
  port_list+=("$OPS_PROXY_PORT")
  kill_ports "${port_list[@]}"

  cleanup_validator_runtime_state
  cleanup_aeron_runtime
  reset_active_runtime_logs
}

build_consensus_jars() {
  local jr_oak_dir="$OAK_ROOT/jackrabbit-oak"
  local build_targets=""
  local build_label=""
  if [ ! -d "$jr_oak_dir" ]; then
    echo "❌ Cannot build: jackrabbit-oak not found at $jr_oak_dir"
    return 1
  fi
  if ! command -v mvn >/dev/null 2>&1; then
    echo "❌ Cannot build: mvn not found"
    return 1
  fi

  # The jar's manifest names the commit it was built from and whether the tree differed from it
  # (Oak-Source-Revision, Oak-Source-Dirty; untracked files count, they can be compiled in).
  local revision dirty=false
  local -a stamp=()
  if revision="$(git -C "$jr_oak_dir" rev-parse --verify -q HEAD 2>/dev/null)"; then
    [ -z "$(git -C "$jr_oak_dir" status --porcelain 2>/dev/null)" ] || dirty=true
    stamp=("-Doak.source.revision=$revision" "-Doak.source.dirty=$dirty")
  fi

  build_targets="$(validator_reactor_modules "$jr_oak_dir")"
  build_label="${build_targets//,/ + }"
  if [ "${#stamp[@]}" -gt 0 ]; then
    echo "• Building $build_label from jackrabbit-oak ${revision:0:10}$([ "$dirty" = "true" ] && echo ' (uncommitted changes)')..."
  else
    echo "• Building $build_label..."
    echo "⚠️  $jr_oak_dir is not a git checkout: the jar's source revision stays unrecorded."
  fi
  (
    cd "$jr_oak_dir"
    mvn -pl "$build_targets" -am package -DskipTests "${stamp[@]+"${stamp[@]}"}"
  ) || return $?

  # The stamp names the checkout as it was when the build started; a checkout that moved or changed while Maven ran
  # (a pull, a branch switch, an edit) may have been compiled in, so the stamp would not describe the jar.
  if [ "${#stamp[@]}" -gt 0 ]; then
    local revision_after dirty_after=false
    revision_after="$(git -C "$jr_oak_dir" rev-parse --verify -q HEAD 2>/dev/null || echo none)"
    [ -z "$(git -C "$jr_oak_dir" status --porcelain 2>/dev/null)" ] || dirty_after=true
    if [ "$revision_after" != "$revision" ] || [ "$dirty_after" != "$dirty" ]; then
      echo "❌ jackrabbit-oak changed during the build (${revision:0:10}$([ "$dirty" = "true" ] && echo ' dirty') → ${revision_after:0:10}$([ "$dirty_after" = "true" ] && echo ' dirty')):"
      echo "   the jar's stamp would not describe its classes. Nothing was staged or launched; rebuild from a quiet checkout."
      return 1
    fi
  fi
}

consensus_jar_is_stale() {
  local consensus_jar="$OAK_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar"
  local -a watch_roots=(
    "$OAK_ROOT/jackrabbit-oak/oak-segment-consensus/src/main/java"
  )
  if [ -d "$OAK_ROOT/jackrabbit-oak/oak-segment-agentic/src/main/java" ] && \
     [ -f "$OAK_ROOT/jackrabbit-oak/pom.xml" ] && \
     grep -q '<module>oak-segment-agentic</module>' "$OAK_ROOT/jackrabbit-oak/pom.xml"; then
    watch_roots+=("$OAK_ROOT/jackrabbit-oak/oak-segment-agentic/src/main/java")
  fi

  if [ ! -f "$consensus_jar" ]; then
    return 0
  fi

  local root
  for root in "${watch_roots[@]}"; do
    if [ -d "$root" ] && find "$root" -type f -newer "$consensus_jar" -print -quit | grep -q .; then
      return 0
    fi
  done

  return 1
}

warn_if_consensus_jar_stale() {
  if [ "$BUILD_ON_START" = "true" ] || [ -n "${OAK_CONSENSUS_JAR:-}" ]; then
    return 0
  fi

  if consensus_jar_is_stale; then
    echo "⚠️  oak-segment-consensus.jar appears stale relative to runtime sources."
    echo "   Launch will use the existing jar unless you pass --build."
    echo "   This can reproduce fixed runtime bugs during mock/test runs."
  fi
}

warn_if_consensus_jar_stale

if [ "$BUILD_ON_START" = "true" ]; then
  build_consensus_jars || exit $?
fi

# Members read every setting from <store>/config; a jar from before that would ignore --config. Refused here,
# before anything is stopped or wiped, rather than by each member's launcher.
launch_jar="${OAK_CONSENSUS_JAR:-$OAK_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar}"
if [ -f "$launch_jar" ] && ! grep -aqF 'org/apache/jackrabbit/oak/segment/consensus/config/ValidatorConfiguration.class' "$launch_jar"; then
  echo "❌ $launch_jar predates validator configuration files: members would ignore --config."
  echo "   Start with --build (the mock console's [b] build), or set OAK_CONSENSUS_JAR to a jar built since."
  exit 1
fi

# Members never run the workspace jar itself: a later build would replace it under them, and the launch record
# could not name what they run. Without OAK_CONSENSUS_JAR, the jar is copied read-only to <root>/jars, named by the
# source revision in its manifest (when stamped) and its content, and pinned like OAK_CONSENSUS_JAR. A stamped jar
# also gets <jar>.provenance, which names the commit it was built from (harness provenance).
stage_workspace_jar() {
  local jar="$1" manifest revision dirty sha staged
  if [ ! -f "$jar" ]; then
    echo "❌ No consensus jar at $jar: start with --build, or set OAK_CONSENSUS_JAR."
    return 1
  fi
  manifest="$(unzip -p "$jar" META-INF/MANIFEST.MF 2>/dev/null | tr -d '\r')"
  revision="$(printf '%s\n' "$manifest" | awk -F': ' '$1 == "Oak-Source-Revision" { print $2 }')"
  dirty="$(printf '%s\n' "$manifest" | awk -F': ' '$1 == "Oak-Source-Dirty" { print $2 }')"
  [[ "$revision" =~ ^[0-9a-f]{7,40}$ ]] || revision=""
  sha="$( (shasum -a 256 "$jar" 2>/dev/null || sha256sum "$jar") | awk '{print $1}')"
  staged="$CLUSTER_RUNTIME_ROOT/jars/oak-segment-consensus-${revision:+${revision:0:10}-}${sha:0:12}.jar"
  if [ ! -f "$staged" ]; then
    mkdir -p "$CLUSTER_RUNTIME_ROOT/jars" && cp "$jar" "$staged.tmp" && chmod 0444 "$staged.tmp" \
      && mv "$staged.tmp" "$staged" || return 1
  else
    touch "$staged"
  fi
  if [ -n "$revision" ]; then
    printf 'source=%s dirtyFiles=%s\n' "$revision" "$([ "$dirty" = "false" ] && echo 0 || echo unknown)" > "$staged.provenance"
  fi
  export OAK_CONSENSUS_JAR="$staged"
  export OAK_CONSENSUS_JAR_SHA256="$sha"
  echo "• Consensus JAR: $jar staged as $staged (sha256 $sha${revision:+, source ${revision:0:10}}$([ "$dirty" = "true" ] && echo ', uncommitted changes'))"
}

# Staged jars pile up, one per build. After staging, keep the jar being launched, the most recently staged one before
# it (rollback) and the jar the launch record names (members still running, or restarted by member.sh, run it);
# delete older jars named oak-segment-consensus-<rev>-<sha12>.jar and their provenance. Other names are never touched.
prune_staged_jars() {
  local keep="$1" recorded jar previous=""
  recorded="$(oak_launch_record_get "$PID_DIR/cluster-launch.env" OAK_CONSENSUS_JAR || true)"
  while IFS= read -r jar; do
    [[ "$(basename "$jar")" =~ ^oak-segment-consensus-[0-9a-f]{7,10}-[0-9a-f]{12}\.jar$ ]] || continue
    [ "$jar" != "$keep" ] && [ "$jar" != "$recorded" ] || continue
    if [ -z "$previous" ]; then
      previous="$jar"
      continue
    fi
    rm -f "$jar" "$jar.provenance" && echo "  - Removed older staged jar $(basename "$jar")"
  done < <(ls -1t "$CLUSTER_RUNTIME_ROOT"/jars/oak-segment-consensus-*-*.jar 2>/dev/null || true)
}
if [ -z "${OAK_CONSENSUS_JAR:-}" ]; then
  stage_workspace_jar "$launch_jar" || exit 1
  prune_staged_jars "$OAK_CONSENSUS_JAR"
fi

ensure_cluster_wallet

echo "• Starting cluster '$CLUSTER_NAME'"
echo "  Runtime root: $CLUSTER_RUNTIME_ROOT"
echo "  HTTP base port: $VALIDATOR_HTTP_BASE_PORT"
echo "  Aeron base port: $AERON_CLUSTER_BASE_PORT"
echo "  OPS proxy port: $OPS_PROXY_PORT"

for node in "${NODES[@]}"; do
  cleanup_stale_pid_file "$PID_DIR/validator-${node}.pid"
done
cleanup_stale_pid_file "$OPS_PROXY_PID_FILE"

if [ "$FRESH" = "true" ]; then
  preflight_cleanup
fi

# Members still running from an earlier launch run the recorded jar; refuse to launch the rest
# with another one (an empty record value means the default workspace search).
require_jar_matches_running_members() {
  local record="$PID_DIR/cluster-launch.env" node running="" recorded_jar recorded_sha
  [ -f "$record" ] || return 0
  for node in "${NODES[@]}"; do
    if is_pid_alive "$(cat "$PID_DIR/validator-${node}.pid" 2>/dev/null || true)"; then
      running="$running validator-$node"
    fi
  done
  [ -n "$running" ] || return 0
  recorded_jar="$(oak_launch_record_get "$record" OAK_CONSENSUS_JAR || true)"
  recorded_sha="$(oak_launch_record_get "$record" OAK_CONSENSUS_JAR_SHA256 || true)"
  if [ "$recorded_jar" = "${OAK_CONSENSUS_JAR:-}" ] && [ "$recorded_sha" = "${OAK_CONSENSUS_JAR_SHA256:-}" ]; then
    return 0
  fi
  echo "❌ Running members ($running ) were launched with OAK_CONSENSUS_JAR=${recorded_jar:-<workspace search>} (sha256 ${recorded_sha:-n/a});"
  echo "   this start would launch the others with OAK_CONSENSUS_JAR=${OAK_CONSENSUS_JAR:-<workspace search>} (sha256 ${OAK_CONSENSUS_JAR_SHA256:-n/a})."
  echo "   Members must run the same jar. Stop the cluster first, or start with the recorded jar."
  return 1
}
if ! require_jar_matches_running_members; then
  exit 1
fi

# Membership-critical launch settings, read by member.sh (and the mock console) so a member
# restarted on its own rejoins with exactly the membership its peers were launched with.
# The sharding, federation and GC variables (OAK_LAUNCH_CONFIG_KEYS) and EXTRA_JAVA_OPTS go in too;
# without them a restarted member would come back unsharded or unfederated. Format: lib/launch-record.sh.
# The blob store and the token's source go in by name only (lib/blob-storage.sh, lib/validator-auth.sh): never a
# key, connection string or token.
write_launch_record() {
  local -a blob_pairs=()
  local pair
  while IFS= read -r pair; do
    blob_pairs+=("$pair")
  done <<EOF
$(oak_blob_record_pairs)
$(oak_auth_record_pairs)
$(oak_launch_record_config_pairs)
EOF
  oak_launch_record_write "$PID_DIR/cluster-launch.env" \
    "OAK_CLUSTER_NAME=$CLUSTER_NAME" \
    "OAK_CLUSTER_SIZE=$CLUSTER_SIZE" \
    "OAK_VALIDATOR_HTTP_BASE_PORT=$VALIDATOR_HTTP_BASE_PORT" \
    "OAK_VALIDATOR_HTTP_PORT_STEP=$VALIDATOR_HTTP_PORT_STEP" \
    "AERON_CLUSTER_BASE_PORT=$AERON_CLUSTER_BASE_PORT" \
    "AERON_DIR_BASE=${AERON_DIR_BASE:-}" \
    "AERON_RAMDISK_ROOT=${AERON_RAMDISK_ROOT:-}" \
    "OAK_BLOCKCHAIN_MODE=$OAK_BLOCKCHAIN_MODE" \
    "OAK_MIXED_MEMBER=${OAK_MIXED_MEMBER:-}" \
    "OAK_MIXED_MEMBER_MODE=${OAK_MIXED_MEMBER_MODE:-}" \
    "OAK_MIXED_MEMBER_RPC_URL=${OAK_MIXED_MEMBER_RPC_URL:-}" \
    "OAK_MIXED_MEMBER_CONTRACT_ADDRESS=${OAK_MIXED_MEMBER_CONTRACT_ADDRESS:-}" \
    "OPS_PROXY_PORT=$OPS_PROXY_PORT" \
    "${blob_pairs[@]}" \
    "EXTRA_JAVA_OPTS=${EXTRA_JAVA_OPTS:-}" \
    "OAK_CONSENSUS_JAR=${OAK_CONSENSUS_JAR:-}" \
    "OAK_CONSENSUS_JAR_SHA256=${OAK_CONSENSUS_JAR_SHA256:-}" \
    "OAK_JAVA_HOME=${OAK_JAVA_HOME:-}" \
    "OAK_CONSENSUS_INGRESS_AUTH=$OAK_CONSENSUS_INGRESS_AUTH" \
    "LAUNCHED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
# Identities are created with the workspace .env.local the validators load (lib/workspace.sh): a
# VALIDATOR_WALLET_PASSPHRASE kept there seals them.
if [ "$OAK_CONSENSUS_INGRESS_AUTH" = "ml-dsa-65" ] && ! oak_ingress_keys_ensure --workspace "$(oak_workspace_root "$SCRIPT_DIR")" \
    "$CLUSTER_RUNTIME_ROOT" "${OAK_CONSENSUS_JAR:-$OAK_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar}" \
    "${NODES[@]}"; then
  exit 1
fi

if ! write_launch_record; then
  exit 1
fi

for node in "${NODES[@]}"; do
  pid_file="$PID_DIR/validator-${node}.pid"
  if [ -f "$pid_file" ] && is_pid_alive "$(cat "$pid_file" 2>/dev/null || true)"; then
    echo "• Validator-$node already running (PID $(cat "$pid_file"))"
    continue
  fi

  rm -f "$pid_file"
  echo "• Starting validator-$node"
  oak_detach "$pid_file" "$LOG_DIR/start-validator-${node}.log" \
    "$VALIDATOR_SCRIPT" "$node"
  sleep 1

done

if [ -f "$OPS_PROXY_PID_FILE" ] && is_pid_alive "$(cat "$OPS_PROXY_PID_FILE" 2>/dev/null || true)"; then
  echo "• OPS proxy already running (PID $(cat "$OPS_PROXY_PID_FILE"))"
else
  rm -f "$OPS_PROXY_PID_FILE"
  if [ ! -d "$OPS_EDGE_WORKER_DIR" ]; then
    echo "⚠️  OPS proxy skipped: edge worker repo not found at $OPS_EDGE_WORKER_DIR"
  elif [ ! -f "$OPS_EDGE_WORKER_DIR/src/ops-api-worker.mjs" ]; then
    echo "⚠️  OPS proxy skipped: src/ops-api-worker.mjs missing in $OPS_EDGE_WORKER_DIR"
  else
    echo "• Starting OPS proxy on :$OPS_PROXY_PORT (mode=$OPS_PROXY_MODE upstream=$OPS_PROXY_UPSTREAM)"
    OPS_MOCK_MODE="$OPS_PROXY_MODE" \
      OPS_UPSTREAM_BASE="$OPS_PROXY_UPSTREAM" \
      OPS_UPSTREAM_AUTH_TOKEN="$OAK_VALIDATOR_AUTH_TOKEN" \
      OPS_MOCK_PORT="$OPS_PROXY_PORT" \
      oak_detach "$OPS_PROXY_PID_FILE" "$OPS_PROXY_LOG_FILE" \
        bash -lc "cd \"$OPS_EDGE_WORKER_DIR\" && exec node src/ops-api-worker.mjs"
    sleep 1
  fi
fi

services_args=()
[ "$NO_CAFFEINATE" = "true" ] && services_args+=(--no-caffeinate)
[ "$ENABLE_WATCHDOG" = "true" ] || services_args+=(--no-watchdog)
[ "$ENABLE_LOAD_OBSERVER" = "true" ] || services_args+=(--no-load-observer)
CLUSTER_RUNTIME_ROOT="$CLUSTER_RUNTIME_ROOT" PID_DIR="$PID_DIR" LOG_DIR="$LOG_DIR" \
  "$SCRIPT_DIR/start-services.sh" "${services_args[@]+"${services_args[@]}"}" || true

deadline=$(( $(date +%s) + WAIT_SECONDS ))
all_up=false
while [ "$(date +%s)" -lt "$deadline" ]; do
  healthy_count=0
  for port in "${HTTP_PORTS[@]}"; do
    code="$(curl -s -o /tmp/oak-start-health-$port.json -w "%{http_code}" "http://127.0.0.1:$port/health" || echo 000)"
    if [ "$code" = "200" ]; then
      healthy_count=$((healthy_count + 1))
    fi
  done
  ops_code="$(oak_vcurl -s -o /tmp/oak-start-ops.json -w "%{http_code}" "http://127.0.0.1:$OPS_PROXY_PORT/ops/v1/overview" || echo 000)"
  if [ "$healthy_count" -eq "${#HTTP_PORTS[@]}" ] && [ "$ops_code" = "200" ]; then
    all_up=true
    break
  fi
  sleep 1
done

if [ "$all_up" = "true" ]; then
  echo "✅ Cluster and OPS proxy are healthy."
else
  healthy_count=0
  for port in "${HTTP_PORTS[@]}"; do
    code="$(curl -s -o /tmp/oak-start-final-health-$port.json -w "%{http_code}" "http://127.0.0.1:$port/health" || echo 000)"
    if [ "$code" = "200" ]; then
      healthy_count=$((healthy_count + 1))
    fi
  done
  ops_code="$(oak_vcurl -s -o /tmp/oak-start-final-ops.json -w "%{http_code}" "http://127.0.0.1:$OPS_PROXY_PORT/ops/v1/overview" || echo 000)"
  if [ "$healthy_count" -eq "${#HTTP_PORTS[@]}" ] && [ "$ops_code" = "200" ]; then
    echo "✅ Cluster and OPS proxy are healthy."
  else
    echo "⚠️  Startup submitted but not fully healthy within ${WAIT_SECONDS}s."
    echo "   Check status with: $SCRIPT_DIR/status-cluster.sh"
  fi
fi
