# Launch record of the local mock validator cluster (sourced; bash 3.2).
#
# start-cluster.sh writes $PID_DIR/cluster-launch.env; lifecycle/member.sh and the mock console
# (src/mock-console.mjs parseLaunchRecord) read it back to relaunch a member exactly as its
# peers were launched.
#
# Format: one KEY=VALUE per line; '#' lines are comments. VALUE is everything after the first
# '=', verbatim: no quoting, no escaping, and the file is never sourced. Both readers split on
# the first '=' only, so values with spaces, ';', '=' and ':' (EXTRA_JAVA_OPTS, the sharding
# routes, e.g. OAK_SHARDING_REMOTE_ROUTES=56-aa=http://127.0.0.1:8190;ab-ff=...) round-trip
# unchanged. A value cannot hold a line break; the writer refuses one rather than corrupt the
# record. (The console trims surrounding whitespace from each line; member.sh does not.)

# Validator settings recorded with the launch (src/validator-config.mjs turns them into the members'
# config files), so a member restarted on its own gets exactly its peers' sharding, federation, GC,
# queue-limit, durability (queue persistence, FileStore flush) and Aeron snapshot configuration. Every key is written, empty when unset. OAK_FEDERATION_RPC_URL is not recorded: it may
# carry an API key. Mirrored by RECORDED_CONFIG_KEYS in src/mock-console.mjs.
OAK_LAUNCH_CONFIG_KEYS="OAK_ADMISSION_ENVELOPE OAK_SHARDING_LOCAL_PREFIXES OAK_SHARDING_REMOTE_ROUTES OAK_SHARDING_REMOTE_TOKEN OAK_FEDERATION_ENTERPRISE_ID OAK_FEDERATION_MODE OAK_FEDERATION_REGISTRY OAK_FEDERATION_DIRECTORY_FILE OAK_FEDERATION_POLL_MS OAK_FEDERATION_MOUNT_TOKEN OAK_GC_ENABLED OAK_GC_TAIL_INTERVAL_MS OAK_GC_FULL_INTERVAL_MS OAK_GC_RETAINED_GENERATIONS OAK_GC_FORCE_TIMEOUT_SECONDS OAK_GC_ESTIMATION_SIZE_DELTA_BYTES OAK_GC_MEMORY_THRESHOLD_PERCENT OAK_GC_BINARY_ENABLED OAK_GC_BINARY_INTERVAL_MS OAK_GC_BINARY_GRACE_MS OAK_GC_BINARY_DELETE_DELAY_MS OAK_CONSENSUS_MAX_PENDING_MESSAGES OAK_CONSENSUS_BACKPRESSURE_TIMEOUT_MS OAK_PROPOSAL_HARD_MAX_PENDING OAK_PROPOSAL_PAYLOAD_SPILL_MAX_BYTES OAK_PROPOSAL_PERSISTENCE_ENABLED OAK_CLUSTER_SNAPSHOT_INTERVAL_MS OAK_CLUSTER_SNAPSHOT_ENTRY_INTERVAL OAK_FILESTORE_FLUSH_INTERVAL_MS"

# oak_launch_record_config_pairs: KEY=VALUE for every OAK_LAUNCH_CONFIG_KEYS variable, as exported now.
oak_launch_record_config_pairs() {
  local key
  for key in $OAK_LAUNCH_CONFIG_KEYS; do
    echo "$key=${!key:-}"
  done
}

# oak_launch_record_write FILE KEY=VALUE... : atomically replace FILE with the given pairs.
oak_launch_record_write() {
  local file="$1" pair nl=$'\n' cr=$'\r'
  shift
  for pair in "$@"; do
    case "$pair" in
      *"$nl"* | *"$cr"*)
        echo "❌ Launch record: ${pair%%=*} contains a line break; refusing to write $file" >&2
        return 1
        ;;
    esac
  done
  {
    echo "# Written by start-cluster.sh at launch; read by member.sh and the mock console. Do not edit."
    printf '%s\n' "$@"
  } > "$file.tmp" || return 1
  mv "$file.tmp" "$file"
}

# oak_launch_record_get FILE KEY : print KEY's value; return 1 when FILE or KEY is absent.
oak_launch_record_get() {
  local file="$1" key="$2" line
  [ -f "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$key="*) echo "${line#*=}"; return 0 ;; esac
  done < "$file"
  return 1
}
