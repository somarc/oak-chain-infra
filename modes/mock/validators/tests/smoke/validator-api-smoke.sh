#!/bin/bash
set -euo pipefail

# shellcheck source=../../lifecycle/lib/validator-auth.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../lifecycle/lib/validator-auth.sh"
oak_auth_load

HOST="${HOST:-http://localhost}"
CLUSTER_SIZE="${OAK_CLUSTER_SIZE:-3}"
VALIDATOR_HTTP_BASE_PORT="${OAK_VALIDATOR_HTTP_BASE_PORT:-8090}"
VALIDATOR_HTTP_PORT_STEP="${OAK_VALIDATOR_HTTP_PORT_STEP:-2}"
NODES=()
LOG_DIR="${LOG_DIR:-$HOME/oak-chain/logs}"
TIMESTAMP=$(date +%Y%m%d-%H%M%S)
LOG_FILE="${LOG_DIR}/validator-api-smoke-${TIMESTAMP}.log"
# STRICT (default): any endpoint failure or missing required field makes the run exit 1.
# SOFT=1 restores the old report-only behaviour (always exit 0).
SOFT="${SOFT:-0}"
STRICT="${STRICT:-true}"
if [ "$SOFT" = "1" ]; then
  STRICT=false
fi
FAILURES=0

if [ "$CLUSTER_SIZE" = "5" ]; then
  NODE_COUNT=5
else
  NODE_COUNT=3
fi

for node in $(seq 0 $((NODE_COUNT - 1))); do
  NODES+=($((VALIDATOR_HTTP_BASE_PORT + (node * VALIDATOR_HTTP_PORT_STEP))))
done

mkdir -p "$LOG_DIR"

# oak_vcurl sends the validator token (lib/validator-auth.sh); no extra headers.
header_args=()

log() {
  echo -e "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG_FILE"
}

# Records one failed check (endpoint error, parse error or missing field).
fail_check() {
  FAILURES=$((FAILURES + 1))
  log "❌ $*"
}

fetch() {
  local url=$1
  local body_file
  body_file=$(mktemp)
  local code
  if [ "${#header_args[@]}" -gt 0 ]; then
    code=$(oak_vcurl -s --max-time 3 -w "%{http_code}" -o "$body_file" "${header_args[@]}" "$url" || echo "000")
  else
    code=$(oak_vcurl -s --max-time 3 -w "%{http_code}" -o "$body_file" "$url" || echo "000")
  fi
  local body
  body=$(cat "$body_file")
  rm -f "$body_file"
  echo "${code}::${body}"
}

extract_field() {
  local json=$1
  local field=$2
  python3 -c 'import json,sys
raw=sys.stdin.read()
field=sys.argv[1]
try:
  data=json.loads(raw)
except Exception as e:
  print(f"__PARSE_ERROR__:{e}")
  sys.exit(0)
cur=data
for part in field.split("."):
  if isinstance(cur, dict) and part in cur:
    cur=cur[part]
  else:
    cur=""
    break
print("" if cur is None else cur)
' "$field" <<<"$json"
}

require_field() {
  local json=$1
  local field=$2
  local label=$3
  local value
  value=$(extract_field "$json" "$field")
  if [[ "$value" == "__PARSE_ERROR__"* ]]; then
    fail_check "${label}: json parse error ${value#__PARSE_ERROR__:}"
    log "   ${label}: body snippet: $(echo "$json" | head -c 200)"
    return 0
  fi
  if [ -z "$value" ]; then
    fail_check "${label}: missing field '${field}'"
  else
    log "✅ ${label}: ${field}=${value}"
  fi
}

check_aeron_cluster_state() {
  local base=$1
  local resp
  resp=$(fetch "${base}/v1/aeron/cluster-state")
  local code="${resp%%::*}"
  local json="${resp#*::}"
  if [ "$code" != "200" ]; then
    fail_check "cluster-state HTTP ${code}: $(echo "$json" | head -c 200)"
    return 0
  fi
  # role replaces the removed /v1/aeron/node-status; leadershipHistory the removed /v1/aeron/leadership-history.
  require_field "$json" "role" "cluster-state"
  require_field "$json" "currentLeader" "cluster-state"
  require_field "$json" "memberCount" "cluster-state"
  require_field "$json" "leadershipHistory" "cluster-state"
}

# GET /v1/ops/snapshots/replication (token) replaces the removed /v1/aeron/replication-lag; same fields under data.
check_replication_snapshot() {
  local base=$1
  local resp
  resp=$(fetch "${base}/v1/ops/snapshots/replication")
  local code="${resp%%::*}"
  local json="${resp#*::}"
  if [ "$code" != "200" ]; then
    fail_check "replication-snapshot HTTP ${code}: $(echo "$json" | head -c 200)"
    return 0
  fi
  local measured
  measured=$(extract_field "$json" "data.measurementAvailable")
  if [ "$measured" = "False" ]; then
    log "⚠️  replication-snapshot: $(extract_field "$json" "data.reason")"
  else
    require_field "$json" "data.replicationLag" "replication-snapshot"
  fi
}

check_consensus_status() {
  local base=$1
  local resp
  resp=$(fetch "${base}/v1/consensus/status")
  local code="${resp%%::*}"
  local json="${resp#*::}"
  if [ "$code" != "200" ]; then
    fail_check "consensus-status HTTP ${code}: $(echo "$json" | head -c 200)"
    return 0
  fi
  # currentTerm and isLeader replace the removed /v1/aeron/raft-metrics.
  require_field "$json" "currentRole" "consensus-status"
  require_field "$json" "currentLeader" "consensus-status"
  require_field "$json" "reachableValidators" "consensus-status"
  require_field "$json" "currentTerm" "consensus-status"
  require_field "$json" "isLeader" "consensus-status"
}

check_blockchain_config() {
  local base=$1
  local resp
  resp=$(fetch "${base}/v1/blockchain/config")
  local code="${resp%%::*}"
  local json="${resp#*::}"
  if [ "$code" != "200" ]; then
    fail_check "blockchain-config HTTP ${code}: $(echo "$json" | head -c 200)"
    return 0
  fi
  require_field "$json" "mode" "blockchain-config"
  require_field "$json" "network" "blockchain-config"
  require_field "$json" "chainId" "blockchain-config"
}

check_queue_stats() {
  local base=$1
  local resp
  resp=$(fetch "${base}/v1/proposals/queue/stats")
  local code="${resp%%::*}"
  local json="${resp#*::}"
  if [ "$code" != "200" ]; then
    fail_check "queue-stats HTTP ${code}: $(echo "$json" | head -c 200)"
    return 0
  fi
  require_field "$json" "mempoolSize" "queue-stats"
  require_field "$json" "verifiedCount" "queue-stats"
  require_field "$json" "batchQueueSize" "queue-stats"
  # pendingCount replaces the removed /v1/proposals/pending/count.
  require_field "$json" "pendingCount" "queue-stats"
}

check_health() {
  local base=$1
  local resp
  resp=$(fetch "${base}/health")
  local code="${resp%%::*}"
  local json="${resp#*::}"
  if [ "$code" != "200" ]; then
    fail_check "health HTTP ${code}: $(echo "$json" | head -c 200)"
    return 0
  fi
  require_field "$json" "status" "health"
  require_field "$json" "currentRole" "health"
}

log "Validator API smoke test"
log "Nodes: ${NODES[*]}"
log "Host: ${HOST}"

for port in "${NODES[@]}"; do
  base="${HOST}:${port}"
  log "--- Checking ${base} ---"
  check_health "$base" || true
  check_blockchain_config "$base" || true
  check_consensus_status "$base" || true
  check_aeron_cluster_state "$base" || true
  check_replication_snapshot "$base" || true
  check_queue_stats "$base" || true
  log "--- Done ${base} ---"
  echo "" | tee -a "$LOG_FILE"
done

if [ "$FAILURES" -eq 0 ]; then
  log "✅ Smoke test complete: all endpoints and required fields present"
  exit 0
fi
if [ "$STRICT" = "true" ]; then
  log "❌ Smoke test failed: ${FAILURES} check(s) failed (SOFT=1 for report-only mode)"
  exit 1
fi
log "⚠️  Smoke test complete with ${FAILURES} failed check(s) (soft mode; exit 0)"
