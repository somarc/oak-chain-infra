#!/bin/bash
# Run a single oak-segment-consensus validator node locally
# Usage: ./run-validator-node.sh <node-id>
# Example: ./run-validator-node.sh 0

set -e

# Get script directory and find workspace root
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Writes the validator's <PID>.cfg.json files (the validator reads no -D option of its own).
CONFIG_WRITER="$SCRIPT_DIR/../../../../src/validator-config.mjs"
# shellcheck source=../lifecycle/lib/blob-storage.sh
source "$SCRIPT_DIR/../lifecycle/lib/blob-storage.sh"
# shellcheck source=../lifecycle/lib/validator-auth.sh
source "$SCRIPT_DIR/../lifecycle/lib/validator-auth.sh"
# shellcheck source=../lifecycle/lib/java-runtime.sh
source "$SCRIPT_DIR/../lifecycle/lib/java-runtime.sh"

detect_workspace_root() {
    if [ -n "${OAK_ROOT:-}" ] && [ -d "${OAK_ROOT}/jackrabbit-oak" ]; then
        echo "$OAK_ROOT"
        return
    fi
    local cursor="$SCRIPT_DIR"
    while [ "$cursor" != "/" ]; do
        if [ -d "$cursor/jackrabbit-oak" ]; then
            echo "$cursor"
            return
        fi
        cursor="$(dirname "$cursor")"
    done
    echo ""
}

WORKSPACE_ROOT="$(detect_workspace_root)"
# With an OAK_CONSENSUS_JAR override the workspace is optional (it only supplies .env.local).
if [ -z "$WORKSPACE_ROOT" ] && [ -z "${OAK_CONSENSUS_JAR:-}" ]; then
    echo "❌ ERROR: Could not locate OAK workspace root (missing jackrabbit-oak)."
    echo "   Set OAK_ROOT explicitly and retry."
    exit 1
fi

# Load environment variables from .env.local if it exists (for API keys, etc.)
if [ -n "$WORKSPACE_ROOT" ] && [ -f "$WORKSPACE_ROOT/.env.local" ]; then
    echo "🔐 Loading environment variables from .env.local"
    set -a  # Auto-export all variables
    source "$WORKSPACE_ROOT/.env.local"
    set +a  # Disable auto-export
fi

# Detect Oak version from pom.xml (dynamic)
get_oak_version() {
    local pom_file="$WORKSPACE_ROOT/jackrabbit-oak/oak-parent/pom.xml"
    if [ -f "$pom_file" ]; then
        grep -m1 '<version>.*SNAPSHOT</version>' "$pom_file" | sed 's/.*<version>\(.*\)<\/version>.*/\1/' | tr -d ' '
    else
        echo "1.91-SNAPSHOT"
    fi
}
OAK_VERSION="${OAK_VERSION:-$(get_oak_version)}"
echo "📦 Oak version: $OAK_VERSION"

sha256_of_file() {
    if command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print $1}'
    else
        sha256sum "$1" | awk '{print $1}'
    fi
}

# Find consensus JAR file (try multiple possible locations and names)
JAR_FILE=""
JAR_SHA256=""
# OAK_CONSENSUS_JAR runs this exact jar (absolute path, must exist) instead of the search below.
# OAK_CONSENSUS_JAR_SHA256 (set by start-cluster.sh and the launch record) pins its content, so a
# jar rebuilt in place after the cluster was launched is refused instead of silently mixed in.
if [ -n "${OAK_CONSENSUS_JAR:-}" ]; then
    case "$OAK_CONSENSUS_JAR" in
        /*) ;;
        *)
            echo "❌ ERROR: OAK_CONSENSUS_JAR must be an absolute path: $OAK_CONSENSUS_JAR"
            exit 1
            ;;
    esac
    if [ ! -f "$OAK_CONSENSUS_JAR" ]; then
        echo "❌ ERROR: OAK_CONSENSUS_JAR does not exist: $OAK_CONSENSUS_JAR"
        exit 1
    fi
    JAR_FILE="$OAK_CONSENSUS_JAR"
    JAR_SHA256="$(sha256_of_file "$JAR_FILE")"
    if [ -z "$JAR_SHA256" ]; then
        echo "❌ ERROR: could not hash OAK_CONSENSUS_JAR: $JAR_FILE"
        exit 1
    fi
    if [ -n "${OAK_CONSENSUS_JAR_SHA256:-}" ] && [ "$OAK_CONSENSUS_JAR_SHA256" != "$JAR_SHA256" ]; then
        echo "❌ ERROR: OAK_CONSENSUS_JAR changed since the cluster was launched"
        echo "   jar:      $JAR_FILE"
        echo "   launched: $OAK_CONSENSUS_JAR_SHA256"
        echo "   now:      $JAR_SHA256"
        echo "   A member must run the jar its peers run. Restore that jar, or relaunch the whole cluster."
        exit 1
    fi
    echo "📦 Consensus JAR override: $JAR_FILE (sha256 $JAR_SHA256)"
# Try standard name first (shade plugin renames to oak-segment-consensus.jar)
elif [ -f "$WORKSPACE_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar" ]; then
    JAR_FILE="$WORKSPACE_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar"
# Try standalone variant with version
elif [ -f "$WORKSPACE_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus-${OAK_VERSION}-standalone.jar" ]; then
    JAR_FILE="$WORKSPACE_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus-${OAK_VERSION}-standalone.jar"
elif [ -f "$SCRIPT_DIR/../../../jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar" ]; then
    JAR_FILE="$(cd "$SCRIPT_DIR/../../.." && pwd)/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar"
elif [ -f "$SCRIPT_DIR/../../../jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus-${OAK_VERSION}-standalone.jar" ]; then
    JAR_FILE="$(cd "$SCRIPT_DIR/../../.." && pwd)/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus-${OAK_VERSION}-standalone.jar"
elif [ -f "jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar" ]; then
    JAR_FILE="$(pwd)/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar"
elif [ -f "jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus-${OAK_VERSION}-standalone.jar" ]; then
    JAR_FILE="$(pwd)/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus-${OAK_VERSION}-standalone.jar"
else
    echo "❌ ERROR: Cannot find oak-segment-consensus.jar"
    echo "   Tried:"
    echo "     - $WORKSPACE_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar"
    echo "     - $WORKSPACE_ROOT/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus-${OAK_VERSION}-standalone.jar"
    echo "     - $(pwd)/jackrabbit-oak/oak-segment-consensus/target/oak-segment-consensus.jar"
    exit 1
fi

# Find agentic JAR file (try multiple possible locations)
AGENTIC_JAR_FILE=""
if [ -f "$WORKSPACE_ROOT/jackrabbit-oak/oak-segment-agentic/target/oak-segment-agentic-${OAK_VERSION}.jar" ]; then
    AGENTIC_JAR_FILE="$WORKSPACE_ROOT/jackrabbit-oak/oak-segment-agentic/target/oak-segment-agentic-${OAK_VERSION}.jar"
elif [ -f "$SCRIPT_DIR/../../../jackrabbit-oak/oak-segment-agentic/target/oak-segment-agentic-${OAK_VERSION}.jar" ]; then
    AGENTIC_JAR_FILE="$(cd "$SCRIPT_DIR/../../.." && pwd)/jackrabbit-oak/oak-segment-agentic/target/oak-segment-agentic-${OAK_VERSION}.jar"
elif [ -f "jackrabbit-oak/oak-segment-agentic/target/oak-segment-agentic-${OAK_VERSION}.jar" ]; then
    AGENTIC_JAR_FILE="$(pwd)/jackrabbit-oak/oak-segment-agentic/target/oak-segment-agentic-${OAK_VERSION}.jar"
fi

NODE_ID=${1:-0}
AERON_CLUSTER_SIZE="${OAK_CLUSTER_SIZE:-3}"
if [ "$AERON_CLUSTER_SIZE" != "3" ] && [ "$AERON_CLUSTER_SIZE" != "5" ]; then
    echo "⚠️  Invalid OAK_CLUSTER_SIZE=$AERON_CLUSTER_SIZE, defaulting to 3"
    AERON_CLUSTER_SIZE="3"
fi
CLUSTER_NAME="${OAK_CLUSTER_NAME:-single-cluster}"
VALIDATOR_HOST="${OAK_VALIDATOR_HOST:-localhost}"
HTTP_BASE_PORT="${OAK_VALIDATOR_HTTP_BASE_PORT:-8090}"
HTTP_PORT_STEP="${OAK_VALIDATOR_HTTP_PORT_STEP:-2}"
CLUSTER_RUNTIME_ROOT="${CLUSTER_RUNTIME_ROOT:-$HOME/oak-chain}"
EXTRA_JAVA_OPTS="${EXTRA_JAVA_OPTS:-}"
# The OAK_* variables below are read by src/validator-config.mjs; exported with this launcher's defaults.
export OAK_BLOCKCHAIN_MODE="${OAK_BLOCKCHAIN_MODE:-mock}"
# One member in another payment mode (campaign q4-mixed-payment-mode, throwaway roots only): start-cluster.sh
# checks and records OAK_MIXED_MEMBER*, and this launcher applies them to that member alone.
if [ -n "${OAK_MIXED_MEMBER:-}" ] && [ "$OAK_MIXED_MEMBER" = "$NODE_ID" ]; then
    export OAK_BLOCKCHAIN_MODE="${OAK_MIXED_MEMBER_MODE:?OAK_MIXED_MEMBER_MODE is required with OAK_MIXED_MEMBER}"
    export OAK_BLOCKCHAIN_RPC_URL="${OAK_MIXED_MEMBER_RPC_URL:-}"
    export OAK_BLOCKCHAIN_CONTRACT_ADDRESS="${OAK_MIXED_MEMBER_CONTRACT_ADDRESS:-}"
    echo "⚠️  Mixed payment mode: validator-$NODE_ID runs in mode $OAK_BLOCKCHAIN_MODE (rpc ${OAK_BLOCKCHAIN_RPC_URL:-unset}, contract ${OAK_BLOCKCHAIN_CONTRACT_ADDRESS:-unset})"
fi
export OAK_CLUSTER_ENV="${OAK_CLUSTER_ENV:-test}"
# Aeron session timeout; our ingress clients keep alive every 1 s.
export OAK_CLUSTER_SESSION_TIMEOUT_SECONDS="${OAK_CLUSTER_SESSION_TIMEOUT_SECONDS:-30}"

# Ports: default 8090, 8092, 8094 for the legacy single-cluster flow.
HTTP_PORT=$((HTTP_BASE_PORT + (NODE_ID * HTTP_PORT_STEP)))

# Store directory for this node
STORE_DIR="$CLUSTER_RUNTIME_ROOT/validator-$NODE_ID"
# Its configuration: rewritten from this launch's settings on every start.
CONFIG_DIR="$STORE_DIR/config"

# Create store directory
mkdir -p "$STORE_DIR"

resolve_aeron_dir_base() {
    if [ -n "${AERON_DIR_BASE:-}" ]; then
        echo "${AERON_DIR_BASE%/}"
        return
    fi
    if [ -n "${AERON_RAMDISK_ROOT:-}" ]; then
        echo "${AERON_RAMDISK_ROOT%/}/${CLUSTER_NAME}/aeron-media"
        return
    fi
    echo "$STORE_DIR/aeron-media"
}

# Log directory
LOG_DIR="${LOG_DIR:-$CLUSTER_RUNTIME_ROOT/logs}"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/validator-$NODE_ID.log"

# Aeron cluster configuration
CLUSTER_BASE_PORT="${AERON_CLUSTER_BASE_PORT:-9000}"
AERON_DIR_BASE="$(resolve_aeron_dir_base)"
AERON_DIR="${AERON_DIR:-${AERON_DIR_BASE}-${NODE_ID}-driver}"
export OAK_HEALTH_PEER_PROBE_MODE="${OAK_HEALTH_PEER_PROBE_MODE:-http}"
# 1 MiB socket buffers and receive window (macOS allows up to kern.ipc.maxsockbuf, 8 MiB). Aeron refuses
# to start when SO_RCVBUF is smaller than the initial window, so keep the window <= the receive buffer.
AERON_SOCKET_SNDBUF="${AERON_SOCKET_SNDBUF:-1048576}"
AERON_SOCKET_RCVBUF="${AERON_SOCKET_RCVBUF:-1048576}"
AERON_RCV_INITIAL_WINDOW="${AERON_RCV_INITIAL_WINDOW:-1048576}"
export OAK_PROPOSAL_BATCH_MAX="${OAK_PROPOSAL_BATCH_MAX:-25}"
export OAK_PROPOSAL_FINALIZATION_CHUNK_SIZE="${OAK_PROPOSAL_FINALIZATION_CHUNK_SIZE:-25}"
export OAK_PROPOSAL_FINALIZATION_CHUNK_DELAY_MS="${OAK_PROPOSAL_FINALIZATION_CHUNK_DELAY_MS:-0}"
export OAK_CONSENSUS_MAX_PENDING_MESSAGES="${OAK_CONSENSUS_MAX_PENDING_MESSAGES:-10000}"
export OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS="${OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS:-30000}"
export OAK_CLUSTER_MAX_CONCURRENT_SESSIONS="${OAK_CLUSTER_MAX_CONCURRENT_SESSIONS:-32}"
export OAK_PROPOSAL_PERSISTENCE_ENABLED="${OAK_PROPOSAL_PERSISTENCE_ENABLED:-true}"
export OAK_PROPOSAL_PERSISTENCE_FLUSH_MS="${OAK_PROPOSAL_PERSISTENCE_FLUSH_MS:-1000}"
export OAK_PROPOSAL_PERSISTENCE_FLUSH_BATCH="${OAK_PROPOSAL_PERSISTENCE_FLUSH_BATCH:-500}"
# Rate limiting is off by default in mock mode; OAK_RATE_LIMIT_{REQUESTS_PER_SECOND,BURST_SIZE,GLOBAL_RPS,WRITE_RPS} tune it.
export OAK_RATE_LIMIT_ENABLED="${OAK_RATE_LIMIT_ENABLED:-false}"
mkdir -p "$(dirname "$AERON_DIR_BASE")"

# Build list of peer URLs from cluster size and node id
if [ "$NODE_ID" -ge "$AERON_CLUSTER_SIZE" ]; then
    echo "❌ ERROR: node-id $NODE_ID is out of range for OAK_CLUSTER_SIZE=$AERON_CLUSTER_SIZE"
    exit 1
fi

PEERS=""
for i in $(seq 0 $((AERON_CLUSTER_SIZE - 1))); do
    if [ "$i" -eq "$NODE_ID" ]; then
        continue
    fi
    peer_port=$((HTTP_BASE_PORT + (i * HTTP_PORT_STEP)))
    if [ -z "$PEERS" ]; then
        PEERS="http://$VALIDATOR_HOST:$peer_port"
    else
        PEERS="$PEERS,http://$VALIDATOR_HOST:$peer_port"
    fi
done

HOSTNAMES=""
for i in $(seq 1 "$AERON_CLUSTER_SIZE"); do
    if [ -z "$HOSTNAMES" ]; then
        HOSTNAMES="$VALIDATOR_HOST"
    else
        HOSTNAMES="$HOSTNAMES,$VALIDATOR_HOST"
    fi
done

# Get JAR file modification times
get_jar_timestamp() {
    local jar_path="$1"
    if [ ! -f "$jar_path" ]; then
        echo ""
        return
    fi
    
    # macOS/BSD stat format
    if stat -f "%Sm" -t "%Y-%m-%d %H:%M:%S" "$jar_path" >/dev/null 2>&1; then
        stat -f "%Sm" -t "%Y-%m-%d %H:%M:%S" "$jar_path"
    # Linux/GNU stat format (fallback)
    elif stat -c "%y" "$jar_path" >/dev/null 2>&1; then
        stat -c "%y" "$jar_path" | cut -d'.' -f1
    else
        ls -lh "$jar_path" | awk '{print $6, $7, $8}'
    fi
}

JAR_MODIFIED=$(get_jar_timestamp "$JAR_FILE")
# A jar from before validators read <store>/config ignores --config and would start without its membership.
if ! grep -aqF 'org/apache/jackrabbit/oak/segment/consensus/config/ValidatorConfiguration.class' "$JAR_FILE"; then
    echo "❌ ERROR: $JAR_FILE predates validator configuration files: it would ignore --config."
    echo "   Rebuild oak-segment-consensus, or relaunch the whole cluster with a jar that reads them."
    exit 1
fi
AGENTIC_JAR_MODIFIED=$(get_jar_timestamp "$AGENTIC_JAR_FILE")

echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "🚀 Starting Validator Node $NODE_ID"
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo "Cluster Name: $CLUSTER_NAME"
echo "HTTP Port: $HTTP_PORT"
echo "HTTP Base Port: $HTTP_BASE_PORT"
echo "Store Dir: $STORE_DIR"
echo "Config Dir: $CONFIG_DIR"
echo "Aeron Dir: $AERON_DIR"
if [ -n "${AERON_RAMDISK_ROOT:-}" ]; then
    echo "Aeron Storage: ramdisk root=${AERON_RAMDISK_ROOT}"
else
    echo "Aeron Storage: disk"
fi
echo "Peers: $PEERS"
echo "Cluster Size: $AERON_CLUSTER_SIZE"
echo "Aeron Base Port: $CLUSTER_BASE_PORT"
echo "Cluster Environment: ${OAK_CLUSTER_ENV:-}"
echo "Aeron Session Timeout: ${OAK_CLUSTER_SESSION_TIMEOUT_SECONDS:-}s"
echo "Log File: $LOG_FILE"
echo "Queue Tuning: persistence.enabled=$OAK_PROPOSAL_PERSISTENCE_ENABLED, persistence.flush.interval.ms=$OAK_PROPOSAL_PERSISTENCE_FLUSH_MS, persistence.flush.batch=$OAK_PROPOSAL_PERSISTENCE_FLUSH_BATCH, max.message.batch=$OAK_PROPOSAL_BATCH_MAX, finalization.chunk.size=$OAK_PROPOSAL_FINALIZATION_CHUNK_SIZE, finalization.chunk.delay.ms=$OAK_PROPOSAL_FINALIZATION_CHUNK_DELAY_MS, max.pending.messages=$OAK_CONSENSUS_MAX_PENDING_MESSAGES, backpressure.timeout.ms=$OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS"
echo "Aeron Max Concurrent Sessions: $OAK_CLUSTER_MAX_CONCURRENT_SESSIONS"
echo "Peer Probe Mode: $OAK_HEALTH_PEER_PROBE_MODE"
oak_blob_default_local "$CLUSTER_RUNTIME_ROOT"
echo "Blob Storage: $(oak_blob_describe)"
# The config references $[env:OAK_VALIDATOR_AUTH_TOKEN]; launchers have exported it already.
if ! oak_auth_ensure || ! oak_auth_refuse_token_java_opts "$EXTRA_JAVA_OPTS"; then
    exit 1
fi
echo "Validator Auth: token from $(oak_auth_describe)"
if [ -n "$EXTRA_JAVA_OPTS" ]; then
    echo "Extra JVM Opts: $EXTRA_JAVA_OPTS"
fi
# OAK_JAVA_HOME (recorded by start-cluster.sh, restored by member.sh) pins the JDK; else java on PATH runs.
JAVA_BIN="$(oak_java_bin)"
if [ -n "${OAK_JAVA_HOME:-}" ]; then
    if [ ! -x "$JAVA_BIN" ]; then
        echo "❌ OAK_JAVA_HOME has no bin/java: $OAK_JAVA_HOME"
        exit 1
    fi
    echo "Java: $(oak_java_version "$OAK_JAVA_HOME") ($OAK_JAVA_HOME)"
else
    echo "Java: java on PATH"
fi
# Aeron ingress authentication: off, or ml-dsa-65 (keys from start-cluster.sh; see IngressAuth).
case "${OAK_CONSENSUS_INGRESS_AUTH:-off}" in
    off) ;;
    ml-dsa-65) echo "Ingress Auth: ML-DSA-65" ;;
    *) echo "❌ OAK_CONSENSUS_INGRESS_AUTH must be off or ml-dsa-65, not $OAK_CONSENSUS_INGRESS_AUTH"; exit 1 ;;
esac
echo ""
echo "📦 JAR Files:"
echo "  Consensus JAR: $JAR_FILE"
if [ -n "$JAR_MODIFIED" ]; then
    echo "  Consensus JAR Modified: $JAR_MODIFIED"
fi
if [ -n "$JAR_SHA256" ]; then
    echo "  Consensus JAR sha256: $JAR_SHA256 (OAK_CONSENSUS_JAR override)"
fi
if [ -n "$AGENTIC_JAR_FILE" ]; then
    echo "  Agentic JAR: $AGENTIC_JAR_FILE"
    if [ -n "$AGENTIC_JAR_MODIFIED" ]; then
        echo "  Agentic JAR Modified: $AGENTIC_JAR_MODIFIED"
    fi
else
    echo "  Agentic JAR: ⚠️  Not found (may be bundled in consensus JAR)"
fi
echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
echo ""

# Blob credentials (and the AWS SDK's AWS_*) stay in the environment the validator inherits: the config
# holds only $[env:…] references to them, and no secret is passed as a -D option, so none shows up in ps.
if ! oak_blob_require || ! oak_blob_refuse_secret_java_opts "$EXTRA_JAVA_OPTS"; then
    exit 1
fi

# Every validator setting goes into $CONFIG_DIR: this launcher's membership, ports and buffers plus the OAK_*
# variables src/validator-config.mjs reads (sharding, federation, GC, blob store, queue, rate limits, ingress).
# It refuses an EXTRA_JAVA_OPTS that still carries a validator -D option, naming the variable to use.
if ! command -v node >/dev/null 2>&1; then
    echo "❌ node is required to write the validator configuration ($CONFIG_WRITER)"
    exit 1
fi
if ! node "$CONFIG_WRITER" write "$CONFIG_DIR" \
    --node-id "$NODE_ID" \
    --hostnames "$HOSTNAMES" \
    --base-port "$CLUSTER_BASE_PORT" \
    --self-url "http://$VALIDATOR_HOST:$HTTP_PORT" \
    --peers "$PEERS" \
    --socket-send-buffer "$AERON_SOCKET_SNDBUF" \
    --socket-receive-buffer "$AERON_SOCKET_RCVBUF" \
    --wallet-keystore "$STORE_DIR/validator-keystore.properties" \
    --java-opts "$EXTRA_JAVA_OPTS"; then
    exit 1
fi

# Run the validator, redirecting output to log file
# Aeron Cluster requires access to internal Java APIs for Agrona Unsafe access. Only JVM, Aeron and
# EXTRA_JAVA_OPTS options remain on the command line.
exec "$JAVA_BIN" \
  --add-opens=java.base/jdk.internal.misc=ALL-UNNAMED \
  -Daeron.dir="$AERON_DIR_BASE" \
  -Daeron.rcv.initial.window.length="$AERON_RCV_INITIAL_WINDOW" \
  $EXTRA_JAVA_OPTS \
  -jar "$JAR_FILE" \
  --port $HTTP_PORT \
  --store "$STORE_DIR" \
  --config "$CONFIG_DIR" \
  >> "$LOG_FILE" 2>&1
