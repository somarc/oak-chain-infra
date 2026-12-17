#!/bin/bash
set -euo pipefail

# shellcheck source=lib/validator-auth.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/validator-auth.sh"
oak_auth_load

CLUSTER_NAME="${OAK_CLUSTER_NAME:-single-cluster}"
HOST="${HOST:-http://127.0.0.1}"
CLUSTER_SIZE="${OAK_CLUSTER_SIZE:-3}"
VALIDATOR_HTTP_BASE_PORT="${OAK_VALIDATOR_HTTP_BASE_PORT:-8090}"
VALIDATOR_HTTP_PORT_STEP="${OAK_VALIDATOR_HTTP_PORT_STEP:-2}"
PORTS=()
OPS_PROXY_PORT="${OPS_PROXY_PORT:-8787}"
OPS_PROXY_URL="${OPS_PROXY_URL:-http://127.0.0.1:${OPS_PROXY_PORT}}"
PREVENT_SLEEP_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/prevent-sleep.sh"
WATCHDOG_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../monitoring/validator-failure-watchdog.sh"
LOAD_OBSERVER_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../monitoring/load-bottleneck-observer.sh"
CLUSTER_RUNTIME_ROOT="${CLUSTER_RUNTIME_ROOT:-$HOME/oak-chain}"
CLUSTER_WALLET_FILE="${CLUSTER_WALLET_FILE:-$CLUSTER_RUNTIME_ROOT/cluster-keystore.properties}"
LAUNCH_RECORD="${PID_DIR:-$CLUSTER_RUNTIME_ROOT/pids}/cluster-launch.env"
# shellcheck source=lib/launch-record.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/launch-record.sh"

if [ "$CLUSTER_SIZE" = "5" ]; then
  NODE_COUNT=5
else
  NODE_COUNT=3
fi

for node in $(seq 0 $((NODE_COUNT - 1))); do
  PORTS+=($((VALIDATOR_HTTP_BASE_PORT + (node * VALIDATOR_HTTP_PORT_STEP))))
done

echo "cluster:${CLUSTER_NAME} runtime-root=${CLUSTER_RUNTIME_ROOT}"

for port in "${PORTS[@]}"; do
  url="$HOST:$port/health/local"
  body_file="/tmp/oak-health-$port.json"
  code=$(oak_vcurl -s --max-time 3 -o "$body_file" -w "%{http_code}" "$url" || echo "000")
  if [ "$code" = "000" ] && [ "$HOST" = "http://localhost" ]; then
    # Fallback for environments where localhost resolution/path differs from loopback literal.
    code=$(oak_vcurl -s --max-time 3 -o "$body_file" -w "%{http_code}" "http://127.0.0.1:$port/health/local" || echo "000")
  fi
  if [ "$code" != "200" ]; then
    echo "validator:$port status=DOWN http=$code"
    continue
  fi
  cluster_body_file="/tmp/oak-cluster-health-$port.json"
  cluster_code=$(oak_vcurl -s --max-time 3 -o "$cluster_body_file" -w "%{http_code}" "$HOST:$port/health" || echo "000")
  # Sharding is on the health snapshot (data.sharding, token via oak_vcurl), not on /health.
  ops_health_file="/tmp/oak-ops-health-$port.json"
  oak_vcurl -s --max-time 3 -o "$ops_health_file" "$HOST:$port/v1/ops/snapshots/health" || rm -f "$ops_health_file"
  role=$(python3 - "$cluster_body_file" "$ops_health_file" <<'PY'
import json
import pathlib
import sys
p = pathlib.Path(sys.argv[1])
try:
    data = json.loads(p.read_text())
    try:
        snapshot = json.loads(pathlib.Path(sys.argv[2]).read_text())
        sharding = snapshot['data']['sharding']
        if not isinstance(sharding, dict):
            sharding = {}
    except Exception:
        sharding = {}
    fields = [
        data.get('currentRole', 'unknown'),
        str(sharding.get('enabled', False)).lower(),
        str(sharding.get('localPrefixes', 'none')),
        str(sharding.get('remoteMountCount', 0)),
        str(sharding.get('authoritativeStoreSeparated', False)).lower(),
        str(data.get('blobStoreType') or 'unknown'),
    ]
    print("|".join(fields))
except Exception:
    print('unknown|false|none|0|false|unknown')
PY
)
  IFS='|' read -r role sharding_enabled local_prefixes remote_mount_count separated blob_store <<<"$role"
  cluster_healthy="unknown"
  if [ -f "$cluster_body_file" ]; then
    cluster_healthy=$(python3 - "$cluster_body_file" <<'PY'
import json
import pathlib
import sys
p = pathlib.Path(sys.argv[1])
try:
    data = json.loads(p.read_text())
    print(str(data.get('clusterHealthy', data.get('success', False))).lower())
except Exception:
    print('unknown')
PY
)
  fi
  echo "validator:$port status=UP role=$role clusterHealthy=$cluster_healthy clusterHttp=$cluster_code sharding=$sharding_enabled local-prefixes=$local_prefixes remote-mounts=$remote_mount_count separated=$separated blob=$blob_store"
done

# The blob store this cluster was launched with (names only; lib/blob-storage.sh).
if blob_backend="$(oak_launch_record_get "$LAUNCH_RECORD" OAK_BLOB_BACKEND)"; then
  case "$blob_backend" in
    aws) echo "blob-store:aws bucket=$(oak_launch_record_get "$LAUNCH_RECORD" OAK_BLOB_AWS_BUCKET || true) endpoint=$(oak_launch_record_get "$LAUNCH_RECORD" OAK_BLOB_AWS_ENDPOINT || true)" ;;
    azure) echo "blob-store:azure container=$(oak_launch_record_get "$LAUNCH_RECORD" OAK_BLOB_AZURE_CONTAINER || true)" ;;
    *) echo "blob-store:UNKNOWN backend=$blob_backend" ;;
  esac
else
  echo "blob-store:UNRECORDED launch-record=$LAUNCH_RECORD"
fi

ops_code=$(oak_vcurl -s --max-time 3 -o /tmp/oak-ops-proxy.json -w "%{http_code}" "$OPS_PROXY_URL/ops/v1/overview" || echo "000")
if [ "$ops_code" = "200" ]; then
  echo "ops-proxy:UP url=$OPS_PROXY_URL"
else
  echo "ops-proxy:DOWN url=$OPS_PROXY_URL http=$ops_code"
fi

if [ -f "$CLUSTER_WALLET_FILE" ]; then
  wallet_addr="$(awk -F'=' '/^walletAddress=/{print $2}' "$CLUSTER_WALLET_FILE" | head -n 1)"
  if [ -n "$wallet_addr" ]; then
    echo "cluster-wallet:UP address=$wallet_addr"
  else
    echo "cluster-wallet:WARN file=$CLUSTER_WALLET_FILE missing-walletAddress"
  fi
else
  echo "cluster-wallet:DOWN file=$CLUSTER_WALLET_FILE"
fi

if [ -x "$PREVENT_SLEEP_SCRIPT" ]; then
  PID_DIR="$CLUSTER_RUNTIME_ROOT/pids" \
    "$PREVENT_SLEEP_SCRIPT" status || echo "sleep-prevention:WARN status-check-failed"
else
  echo "sleep-prevention:UNAVAILABLE script-missing"
fi

if [ -x "$WATCHDOG_SCRIPT" ]; then
  "$WATCHDOG_SCRIPT" --status || true
else
  echo "validator-watchdog:UNAVAILABLE script-missing"
fi

if [ -x "$LOAD_OBSERVER_SCRIPT" ]; then
  "$LOAD_OBSERVER_SCRIPT" --status || true
else
  echo "load-observer:UNAVAILABLE script-missing"
fi
