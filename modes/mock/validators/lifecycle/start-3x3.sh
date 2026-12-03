#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
START_CLUSTER_SCRIPT="$SCRIPT_DIR/start-cluster.sh"
# shellcheck source=lib/blob-storage.sh
source "$SCRIPT_DIR/lib/blob-storage.sh"
CONFIG_DIR="$SCRIPT_DIR/../config"
BASE_CONFIGS=("$CONFIG_DIR/mock.env")
CLUSTER_A_CONFIG="${CLUSTER_A_CONFIG:-$CONFIG_DIR/3x3-cluster-a.env}"
CLUSTER_B_CONFIG="${CLUSTER_B_CONFIG:-$CONFIG_DIR/3x3-cluster-b.env}"
# start/stop/status-3x2.sh run these scripts with CLUSTER_C_CONFIG set but empty: no cluster C.
CLUSTER_C_CONFIG="${CLUSTER_C_CONFIG-$CONFIG_DIR/3x3-cluster-c.env}"
FORWARD_ARGS=()
WITH_MONITORS=false
BUILD_ONCE=false

usage() {
  cat <<EOF
Usage: $(basename "$0") [start-cluster args...] [--cluster-a-config path] [--cluster-b-config path] [--cluster-c-config path] [--with-monitors]

Default behavior:
  - starts clusters A, B, and C as separate 3-node Aeron clusters (A and B only for 3x2)
  - forwards --build only to cluster A so jars are built once per launch
  - disables watchdog/load-observer for the multi-cluster topology unless --with-monitors is set
  - refuses to start unless every cluster's blob storage is configured and no two clusters share a
    bucket/container (OAK_BLOB_* from your shell; per-cluster CLUSTER_A/B/C_BLOB_AWS_BUCKET or
    CLUSTER_A/B/C_BLOB_AZURE_CONTAINER, see lib/blob-storage.sh)
  - sources:
      * modes/mock/validators/config/mock.env
      * cluster-specific 3x3 (or 3x2) env file
EOF
}

load_cluster_env() {
  local cluster_config="$1"
  set -a
  for cfg in "${BASE_CONFIGS[@]}" "$cluster_config"; do
    if [ -f "$cfg" ]; then
      # shellcheck disable=SC1090
      source "$cfg"
    else
      echo "❌ Missing config file: $cfg"
      exit 1
    fi
  done
  set +a
}

cluster_aeron_range() {
  local cluster_config="$1"
  (
    load_cluster_env "$cluster_config"
    local cluster_size="${OAK_CLUSTER_SIZE:-3}"
    local start_port="${AERON_CLUSTER_BASE_PORT:-9000}"
    local end_port=$((start_port + ((cluster_size - 1) * 100) + 6))
    printf '%s|%s|%s|%s\n' \
      "${OAK_CLUSTER_NAME:-unknown}" \
      "$cluster_size" \
      "$start_port" \
      "$end_port"
  )
}

assert_distinct_aeron_ranges() {
  local left_name="$1"
  local left_size="$2"
  local left_start="$3"
  local left_end="$4"
  local right_name="$5"
  local right_size="$6"
  local right_start="$7"
  local right_end="$8"

  if [ "$left_start" -le "$right_end" ] && [ "$right_start" -le "$left_end" ]; then
    echo "❌ Aeron port overlap detected between $left_name and $right_name"
    echo "   $left_name size=$left_size range=${left_start}-${left_end}"
    echo "   $right_name size=$right_size range=${right_start}-${right_end}"
    echo "   Adjust AERON_CLUSTER_BASE_PORT values before starting a multi-cluster topology."
    exit 1
  fi
}

validate_no_aeron_overlap() {
  local a_name a_size a_start a_end
  local b_name b_size b_start b_end
  local c_name c_size c_start c_end

  IFS='|' read -r a_name a_size a_start a_end < <(cluster_aeron_range "$CLUSTER_A_CONFIG")
  IFS='|' read -r b_name b_size b_start b_end < <(cluster_aeron_range "$CLUSTER_B_CONFIG")

  assert_distinct_aeron_ranges "$a_name" "$a_size" "$a_start" "$a_end" "$b_name" "$b_size" "$b_start" "$b_end"
  [ -n "$CLUSTER_C_CONFIG" ] || return 0
  IFS='|' read -r c_name c_size c_start c_end < <(cluster_aeron_range "$CLUSTER_C_CONFIG")
  assert_distinct_aeron_ranges "$a_name" "$a_size" "$a_start" "$a_end" "$c_name" "$c_size" "$c_start" "$c_end"
  assert_distinct_aeron_ranges "$b_name" "$b_size" "$b_start" "$b_end" "$c_name" "$c_size" "$c_start" "$c_end"
}

# "identity<TAB>name" of one cluster's blob store; fails (naming missing variables) when unconfigured.
cluster_blob_store() {
  (
    load_cluster_env "$1"
    oak_blob_default_local "$CLUSTER_RUNTIME_ROOT"
    oak_blob_require || exit 1
    printf '%s\t%s\n' "$(oak_blob_identity)" "$(oak_blob_store_name)"
  )
}

# Every cluster needs a configured blob store of its own: checked before any cluster starts.
validate_distinct_blob_stores() {
  local label config facts id name
  local -a entries=()
  for label in a b c; do
    case "$label" in
      a) config="$CLUSTER_A_CONFIG" ;;
      b) config="$CLUSTER_B_CONFIG" ;;
      c) config="$CLUSTER_C_CONFIG" ;;
    esac
    [ -n "$config" ] || continue
    if ! facts="$(cluster_blob_store "$config")"; then
      echo "❌ Blob storage of cluster-$label ($config) is not configured; see above."
      exit 1
    fi
    IFS=$'\t' read -r id name <<<"$facts"
    entries+=("cluster-$label" "$id" "$name")
  done
  oak_blob_require_distinct "${entries[@]}" || exit 1
}

start_named_cluster() {
  local label="$1"
  local cluster_config="$2"
  shift 2

  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "🚀 Starting $label"
  echo "   config: $cluster_config"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

  (
    load_cluster_env "$cluster_config"
    if [ "${#FORWARD_ARGS[@]}" -gt 0 ] || [ "$#" -gt 0 ]; then
      "$START_CLUSTER_SCRIPT" "${FORWARD_ARGS[@]}" "$@"
    else
      "$START_CLUSTER_SCRIPT"
    fi
  )
}

while (($# > 0)); do
  case "$1" in
    --cluster-a-config)
      shift
      CLUSTER_A_CONFIG="$1"
      ;;
    --cluster-b-config)
      shift
      CLUSTER_B_CONFIG="$1"
      ;;
    --cluster-c-config)
      shift
      CLUSTER_C_CONFIG="$1"
      ;;
    --with-monitors)
      WITH_MONITORS=true
      ;;
    --build)
      BUILD_ONCE=true
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      FORWARD_ARGS+=("$1")
      ;;
  esac
  shift
done

if [ "$WITH_MONITORS" = "false" ]; then
  FORWARD_ARGS+=(--no-watchdog --no-load-observer)
fi

validate_no_aeron_overlap
validate_distinct_blob_stores

if [ "$BUILD_ONCE" = "true" ]; then
  start_named_cluster "cluster-a" "$CLUSTER_A_CONFIG" --build
else
  start_named_cluster "cluster-a" "$CLUSTER_A_CONFIG"
fi
start_named_cluster "cluster-b" "$CLUSTER_B_CONFIG"
TOPOLOGY=3x2
if [ -n "$CLUSTER_C_CONFIG" ]; then
  start_named_cluster "cluster-c" "$CLUSTER_C_CONFIG"
  TOPOLOGY=3x3
fi

echo ""
echo "✅ ${TOPOLOGY} topology launch submitted."
echo "   Check status with: $SCRIPT_DIR/status-${TOPOLOGY}.sh"
