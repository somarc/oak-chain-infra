#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VALIDATOR_SCRIPT="$SCRIPT_DIR/../debug/run-validator-node.sh"
# Monitoring and prevent-sleep are shared with mock mode; the watchdog calls this mode's status-cluster.sh.
MOCK_VALIDATORS_DIR="$SCRIPT_DIR/../../../mock/validators"
PREVENT_SLEEP_SCRIPT="$MOCK_VALIDATORS_DIR/lifecycle/prevent-sleep.sh"
WATCHDOG_SCRIPT="$MOCK_VALIDATORS_DIR/monitoring/validator-failure-watchdog.sh"
LOAD_OBSERVER_SCRIPT="$MOCK_VALIDATORS_DIR/monitoring/load-bottleneck-observer.sh"
# shellcheck source=../../../mock/validators/lifecycle/lib/blob-storage.sh
source "$MOCK_VALIDATORS_DIR/lifecycle/lib/blob-storage.sh"
# shellcheck source=../../../mock/validators/lifecycle/lib/validator-auth.sh
source "$MOCK_VALIDATORS_DIR/lifecycle/lib/validator-auth.sh"
# shellcheck source=../../../mock/validators/lifecycle/lib/java-runtime.sh
source "$MOCK_VALIDATORS_DIR/lifecycle/lib/java-runtime.sh"
# shellcheck source=../../../mock/validators/lifecycle/lib/workspace.sh
source "$MOCK_VALIDATORS_DIR/lifecycle/lib/workspace.sh"
# shellcheck source=../../../mock/validators/lifecycle/lib/ingress-auth.sh
source "$MOCK_VALIDATORS_DIR/lifecycle/lib/ingress-auth.sh"
export LIFECYCLE_DIR="$SCRIPT_DIR"
PID_DIR="${PID_DIR:-$HOME/oak-chain/pids}"
LOG_DIR="${LOG_DIR:-$HOME/oak-chain/logs}"
OAK_ROOT="$(cd "$SCRIPT_DIR/../../../../.." && pwd)"
# Preferred location: dedicated edge worker repo. Keep OPS_DASHBOARD_DIR as fallback for compatibility.
OPS_EDGE_WORKER_DIR="${OPS_EDGE_WORKER_DIR:-$OAK_ROOT/oak-chain-edge-worker}"
if [ -n "${OPS_DASHBOARD_DIR:-}" ] && [ "${OPS_DASHBOARD_DIR:-}" != "$OPS_EDGE_WORKER_DIR" ]; then
  OPS_EDGE_WORKER_DIR="$OPS_DASHBOARD_DIR"
fi
OPS_PROXY_PID_FILE="$PID_DIR/ops-proxy.pid"
OPS_PROXY_LOG_FILE="$LOG_DIR/start-ops-proxy.log"
OPS_PROXY_PORT="${OPS_PROXY_PORT:-8787}"
OPS_PROXY_MODE="${OPS_PROXY_MODE:-proxy}"
OPS_PROXY_UPSTREAM="${OPS_PROXY_UPSTREAM:-http://127.0.0.1:8090}"
WAIT_SECONDS="${WAIT_SECONDS:-60}"
ENABLE_WATCHDOG="${ENABLE_WATCHDOG:-true}"
ENABLE_LOAD_OBSERVER="${ENABLE_LOAD_OBSERVER:-true}"
CLUSTER_SIZE="${OAK_CLUSTER_SIZE:-3}"
CLUSTER_WALLET_FILE="${CLUSTER_WALLET_FILE:-$HOME/oak-chain/cluster-keystore.properties}"
MODE_CONFIG_FILE="${MODE_CONFIG_FILE:-$SCRIPT_DIR/../config/sepolia.env}"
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
    echo "${AERON_RAMDISK_ROOT%/}/sepolia/aeron-media"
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
Usage: $(basename "$0") [--fresh] [--build] [--cluster-size 3|5] [--config path] [--rpc-url URL] [--contract-address 0x...] [--reset-cluster-wallet] [--no-caffeinate] [--wait-seconds N]

Options:
  --fresh            Stop validators/proxy, clean Aeron runtime dirs, then start clean.
  --build            Build oak-segment-consensus and optional validator-side modules present in the current branch.
  --cluster-size N   Aeron member count for local cluster (3 or 5). Default: $CLUSTER_SIZE.
  --config path      Sepolia mode env file to source (default: $MODE_CONFIG_FILE).
  --rpc-url URL      Override OAK_BLOCKCHAIN_RPC_URL.
  --contract-address 0x... Override OAK_BLOCKCHAIN_CONTRACT_ADDRESS.
  --reset-cluster-wallet  Delete and regenerate cluster wallet before startup.
  --no-caffeinate    Do not start sleep prevention.
  --wait-seconds N   Readiness wait timeout (default: $WAIT_SECONDS).
  --no-watchdog      Disable validator failure watchdog auto-start.
  --no-load-observer Disable load bottleneck observer auto-start.

Environment:
  OAK_BLOB_BACKEND           file (default: \$HOME/oak-chain/blobs, validators on this host only), aws (AWS S3,
                             Cloudflare R2, S3-compatible) or azure, with its settings
                             (OAK_BLOB_AWS_* / OAK_BLOB_AZURE_*). Secrets come from your shell environment only;
                             see ../../../mock/validators/lifecycle/lib/blob-storage.sh
  OAK_PROPOSAL_BATCH_MAX                Queue sender batch max
  OAK_PROPOSAL_FINALIZATION_CHUNK_SIZE  Finalization chunk size
  OAK_PROPOSAL_FINALIZATION_CHUNK_DELAY_MS Delay between finalization chunks in ms (default 0)
  OAK_PROPOSAL_PERSISTENCE_ENABLED      true|false queue durability persistence
  OAK_PROPOSAL_PERSISTENCE_FLUSH_MS     Proposal queue persistence flush interval ms
  OAK_PROPOSAL_PERSISTENCE_FLUSH_BATCH  Proposal queue persistence flush batch size
  OAK_CONSENSUS_MAX_PENDING_MESSAGES    Backpressure pending cap
  OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS Backpressure timeout ms
  MODE_CONFIG_FILE                      Sepolia mode env file (default: $MODE_CONFIG_FILE)
  OAK_CONSENSUS_INGRESS_AUTH            ml-dsa-65 (default and required): Aeron ingress admits only members proving
                                        their ML-DSA-65 identity; missing identities and \$HOME/oak-chain/pq-trusted-keys.txt
                                        are created from the jar.
  AERON_RAMDISK_ROOT                    Optional ramdisk root for derived Aeron dirs (example: /Volumes/OakAeron)
EOF
}

load_mode_config() {
  if [ ! -f "$MODE_CONFIG_FILE" ]; then
    echo "❌ Missing Sepolia config file: $MODE_CONFIG_FILE"
    echo "   Create one from: $SCRIPT_DIR/../config/sepolia.env.example"
    return 1
  fi

  set -a
  # shellcheck disable=SC1090
  source "$MODE_CONFIG_FILE"
  set +a
}

validate_sepolia_config() {
  if [ "${OAK_BLOCKCHAIN_MODE:-}" != "sepolia" ]; then
    echo "• Forcing OAK_BLOCKCHAIN_MODE=sepolia"
    export OAK_BLOCKCHAIN_MODE="sepolia"
  fi

  if [ -z "${OAK_BLOCKCHAIN_RPC_URL:-}" ]; then
    echo "❌ OAK_BLOCKCHAIN_RPC_URL is required for Sepolia mode"
    return 1
  fi
  if [ -z "${OAK_BLOCKCHAIN_CONTRACT_ADDRESS:-}" ]; then
    echo "❌ OAK_BLOCKCHAIN_CONTRACT_ADDRESS is required for Sepolia mode"
    return 1
  fi

  case "$OAK_BLOCKCHAIN_RPC_URL" in
    http://*|https://*) ;;
    *)
      echo "❌ OAK_BLOCKCHAIN_RPC_URL must be an http(s) URL"
      return 1
      ;;
  esac
}

FRESH=false
NO_CAFFEINATE=false
RESET_CLUSTER_WALLET=false
BUILD_ON_START=false
RPC_URL_OVERRIDE=""
CONTRACT_ADDRESS_OVERRIDE=""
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
    --config)
      shift
      if [ -z "${1:-}" ]; then
        echo "Missing value for --config"
        usage
        exit 1
      fi
      MODE_CONFIG_FILE="$1"
      ;;
    --rpc-url)
      shift
      if [ -z "${1:-}" ]; then
        echo "Missing value for --rpc-url"
        usage
        exit 1
      fi
      RPC_URL_OVERRIDE="$1"
      ;;
    --contract-address)
      shift
      if [ -z "${1:-}" ]; then
        echo "Missing value for --contract-address"
        usage
        exit 1
      fi
      CONTRACT_ADDRESS_OVERRIDE="$1"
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

if ! load_mode_config; then
  exit 1
fi

if [ -n "$RPC_URL_OVERRIDE" ]; then
  export OAK_BLOCKCHAIN_RPC_URL="$RPC_URL_OVERRIDE"
fi
if [ -n "$CONTRACT_ADDRESS_OVERRIDE" ]; then
  export OAK_BLOCKCHAIN_CONTRACT_ADDRESS="$CONTRACT_ADDRESS_OVERRIDE"
fi

if ! validate_sepolia_config; then
  exit 1
fi

# Aeron ingress authentication (oak-segment-consensus IngressAuth): Sepolia validators refuse to start without
# ml-dsa-65. Each member's identity is in its store; every member trusts $HOME/oak-chain/pq-trusted-keys.txt.
case "${OAK_CONSENSUS_INGRESS_AUTH:=ml-dsa-65}" in
  ml-dsa-65) export OAK_CONSENSUS_INGRESS_AUTH ;;
  *) echo "❌ Sepolia validators need OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65, not $OAK_CONSENSUS_INGRESS_AUTH"; exit 1 ;;
esac

# Blob storage, before anything is stopped or launched. Without OAK_BLOB_BACKEND the validators on
# this host share $HOME/oak-chain/blobs. The validators inherit the OAK_BLOB_* / AWS_* environment;
# secrets are never passed as -D options.
oak_blob_default_local "$HOME/oak-chain"
if ! oak_blob_require; then
  exit 1
fi
echo "• Blob storage: $(oak_blob_describe)"
# Validator API token (lib/validator-auth.sh): validators and the OPS proxy inherit it, never as a -D option.
# Validators on several hosts need the same token: export OAK_VALIDATOR_AUTH_TOKEN on each.
if ! oak_auth_ensure || ! oak_auth_refuse_token_java_opts "${EXTRA_JAVA_OPTS:-}"; then
  exit 1
fi
echo "• Validator auth: token from $(oak_auth_describe)"

if [ "$CLUSTER_SIZE" != "3" ] && [ "$CLUSTER_SIZE" != "5" ]; then
  echo "Invalid OAK_CLUSTER_SIZE=$CLUSTER_SIZE (expected 3 or 5)"
  exit 1
fi
export OAK_CLUSTER_SIZE="$CLUSTER_SIZE"

if [ "$CLUSTER_SIZE" = "5" ]; then
  NODES=(0 1 2 3 4)
  HTTP_PORTS=(8090 8092 8094 8096 8098)
else
  NODES=(0 1 2)
  HTTP_PORTS=(8090 8092 8094)
fi

cluster_wallet_address() {
  if [ -f "$CLUSTER_WALLET_FILE" ]; then
    awk -F'=' '/^walletAddress=/{print $2}' "$CLUSTER_WALLET_FILE" | head -n 1
  fi
}

generate_cluster_wallet() {
  local jar_file="$CONSENSUS_JAR"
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

kill_ports() {
  for port in "$@"; do
    local pids
    pids="$(lsof -ti :"$port" 2>/dev/null || true)"
    if [ -n "$pids" ]; then
      echo "• Clearing port $port"
      echo "$pids" | xargs kill -9 2>/dev/null || true
    fi
  done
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
    path="$HOME/oak-chain/validator-$node/aeron-cluster-node-$node"
    if [ -d "$path" ]; then
      echo "  - Removing: $path"
      rm -rf "$path" 2>/dev/null && cleaned_count=$((cleaned_count + 1)) || true
    fi
    path="$HOME/oak-chain/validator-$node/aeron-cluster-node-$node-driver"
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
    path="$HOME/oak-chain/validator-$node/aeron-$username-$node-driver"
    if [ -d "$path" ]; then
      echo "  - Removing: $path"
      rm -rf "$path" 2>/dev/null || true
    fi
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

  if [ "$cleaned_count" -gt 0 ]; then
    echo "• Cleaned $cleaned_count Aeron cluster directory(ies)"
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
  if [ -n "${VALIDATOR_PROCESS_MATCH:-}" ]; then
    java_pids="$(pgrep -f "oak-segment-consensus.*${VALIDATOR_PROCESS_MATCH}" 2>/dev/null || true)"
  else
    java_pids="$(pgrep -f "oak-segment-consensus.*${CLUSTER_RUNTIME_ROOT}" 2>/dev/null || true)"
  fi
  if [ -n "$java_pids" ]; then
    echo "• Found validator processes: $java_pids"
    echo "  -> Sending TERM signal..."
    echo "$java_pids" | xargs kill 2>/dev/null || true
    sleep 3
    if [ -n "${VALIDATOR_PROCESS_MATCH:-}" ]; then
      java_pids="$(pgrep -f "oak-segment-consensus.*${VALIDATOR_PROCESS_MATCH}" 2>/dev/null || true)"
    else
      java_pids="$(pgrep -f "oak-segment-consensus.*${CLUSTER_RUNTIME_ROOT}" 2>/dev/null || true)"
    fi
    if [ -n "$java_pids" ]; then
      echo "  -> Force killing remaining processes: $java_pids"
      echo "$java_pids" | xargs kill -9 2>/dev/null || true
    fi
  fi

  local port_list=("${HTTP_PORTS[@]}")
  port_list+=(8091 8093 8095)
  for node in "${NODES[@]}"; do
    for offset in 0 1 2 3 4 5; do
      port_list+=($((9000 + (node * 100) + offset)))
    done
  done
  port_list+=("$OPS_PROXY_PORT")
  kill_ports "${port_list[@]}"

  cleanup_aeron_runtime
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

  build_targets="$(validator_reactor_modules "$jr_oak_dir")"
  build_label="${build_targets//,/ + }"
  echo "• Building $build_label..."
  (
    cd "$jr_oak_dir"
    mvn -pl "$build_targets" -am package -DskipTests
  )
}

if [ "$BUILD_ON_START" = "true" ]; then
  build_consensus_jars
fi

# The jar and environment the validators will run with (debug/run-validator-node.sh, lib/workspace.sh):
# OAK_CONSENSUS_JAR, else the same search of the workspace (oak-segment-consensus.jar or its -standalone variant),
# and the workspace .env.local. The cluster wallet and the ingress identities are created from them.
WORKSPACE_ROOT="$(oak_workspace_root "$SCRIPT_DIR")"
CONSENSUS_JAR="${OAK_CONSENSUS_JAR:-}"
if [ -z "$CONSENSUS_JAR" ] && ! CONSENSUS_JAR="$(oak_consensus_jar_search "$WORKSPACE_ROOT" "$SCRIPT_DIR/../../.." \
    "${OAK_VERSION:-$(oak_version "$WORKSPACE_ROOT")}")"; then
  echo "❌ Cannot find oak-segment-consensus.jar where the validators look for it:"
  oak_consensus_jar_candidates "$WORKSPACE_ROOT" "$SCRIPT_DIR/../../.." "${OAK_VERSION:-$(oak_version "$WORKSPACE_ROOT")}" \
    | sed 's/^/   - /'
  echo "   Start with --build, or set OAK_CONSENSUS_JAR."
  exit 1
fi

ensure_cluster_wallet
if ! oak_ingress_keys_ensure --workspace "$WORKSPACE_ROOT" "$HOME/oak-chain" "$CONSENSUS_JAR" "${NODES[@]}"; then
  exit 1
fi
echo "• Sepolia mode: rpc=$OAK_BLOCKCHAIN_RPC_URL"
echo "• Sepolia mode: contract=$OAK_BLOCKCHAIN_CONTRACT_ADDRESS"

for node in "${NODES[@]}"; do
  cleanup_stale_pid_file "$PID_DIR/validator-${node}.pid"
done
cleanup_stale_pid_file "$OPS_PROXY_PID_FILE"

if [ "$FRESH" = "true" ]; then
  preflight_cleanup
fi

for node in "${NODES[@]}"; do
  pid_file="$PID_DIR/validator-${node}.pid"
  if [ -f "$pid_file" ] && is_pid_alive "$(cat "$pid_file" 2>/dev/null || true)"; then
    echo "• Validator-$node already running (PID $(cat "$pid_file"))"
    continue
  fi

  rm -f "$pid_file"
  echo "• Starting validator-$node"
  nohup "$VALIDATOR_SCRIPT" "$node" > "$LOG_DIR/start-validator-${node}.log" 2>&1 &
  echo $! > "$pid_file"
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
    (
      cd "$OPS_EDGE_WORKER_DIR"
      OPS_MOCK_MODE="$OPS_PROXY_MODE" \
      OPS_UPSTREAM_BASE="$OPS_PROXY_UPSTREAM" \
      OPS_UPSTREAM_AUTH_TOKEN="$OAK_VALIDATOR_AUTH_TOKEN" \
      OPS_MOCK_PORT="$OPS_PROXY_PORT" \
      nohup node src/ops-api-worker.mjs > "$OPS_PROXY_LOG_FILE" 2>&1 &
      echo $! > "$OPS_PROXY_PID_FILE"
    )
    sleep 1
  fi
fi

if [ "$NO_CAFFEINATE" = "false" ] && [ -x "$PREVENT_SLEEP_SCRIPT" ]; then
  PID_DIR="$PID_DIR" "$PREVENT_SLEEP_SCRIPT" start >/dev/null 2>&1 || true
fi

if [ "$ENABLE_WATCHDOG" = "true" ] && [ -x "$WATCHDOG_SCRIPT" ]; then
  WATCHDOG_INTERVAL_SECONDS="${WATCHDOG_INTERVAL_SECONDS:-5}" \
    OAK_CLUSTER_SIZE="$CLUSTER_SIZE" \
    "$WATCHDOG_SCRIPT" --start >/dev/null 2>&1 || true
fi

if [ "$ENABLE_LOAD_OBSERVER" = "true" ] && [ -x "$LOAD_OBSERVER_SCRIPT" ]; then
  OBSERVER_INTERVAL_SECONDS="${OBSERVER_INTERVAL_SECONDS:-5}" \
    OAK_CLUSTER_SIZE="$CLUSTER_SIZE" \
    "$LOAD_OBSERVER_SCRIPT" --start >/dev/null 2>&1 || true
fi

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
