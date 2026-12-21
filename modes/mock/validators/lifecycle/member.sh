#!/bin/bash
# Per-member lifecycle for the local mock validator cluster.
#
# Each validator is an independent process that holds a fixed member id in a static Aeron
# membership. Stopping a member never shrinks the cluster: quorum stays a majority of the
# configured size. Whole-cluster lifecycle remains start-cluster.sh / stop-cluster.sh.
#
# Membership-critical settings (cluster size, ports, Aeron dirs), the sharding, federation and GC
# variables, a mixed-mode member's OAK_MIXED_MEMBER* and EXTRA_JAVA_OPTS come from the launch record that start-cluster.sh writes to
# $PID_DIR/cluster-launch.env, so a restarted member rejoins with the membership, shard map,
# configuration and blob store (bucket/container; credentials stay in the environment) its peers
# were launched with. The validator launcher turns them into the member's <store>/config files.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/detach.sh
source "$SCRIPT_DIR/lib/detach.sh"
# shellcheck source=lib/launch-record.sh
source "$SCRIPT_DIR/lib/launch-record.sh"
# shellcheck source=lib/java-runtime.sh
source "$SCRIPT_DIR/lib/java-runtime.sh"
# shellcheck source=lib/ingress-auth.sh
source "$SCRIPT_DIR/lib/ingress-auth.sh"
VALIDATOR_SCRIPT="${VALIDATOR_SCRIPT:-$SCRIPT_DIR/../debug/run-validator-node.sh}"
CLUSTER_RUNTIME_ROOT="${CLUSTER_RUNTIME_ROOT:-$HOME/oak-chain}"
PID_DIR="${PID_DIR:-$CLUSTER_RUNTIME_ROOT/pids}"
LOG_DIR="${LOG_DIR:-$CLUSTER_RUNTIME_ROOT/logs}"
LAUNCH_RECORD="$PID_DIR/cluster-launch.env"
STOP_WAIT_SECONDS="${STOP_WAIT_SECONDS:-30}"
KILL_WAIT_SECONDS="${KILL_WAIT_SECONDS:-10}"
STOP_ESCALATE="${STOP_ESCALATE:-true}"
RECORD_KEYS="OAK_CLUSTER_NAME OAK_CLUSTER_SIZE OAK_VALIDATOR_HTTP_BASE_PORT OAK_VALIDATOR_HTTP_PORT_STEP AERON_CLUSTER_BASE_PORT AERON_DIR_BASE AERON_RAMDISK_ROOT OAK_BLOCKCHAIN_MODE OAK_MIXED_MEMBER OAK_MIXED_MEMBER_MODE OAK_MIXED_MEMBER_RPC_URL OAK_MIXED_MEMBER_CONTRACT_ADDRESS EXTRA_JAVA_OPTS OAK_BLOB_BACKEND OAK_BLOB_FILE_PATH OAK_BLOB_AWS_BUCKET OAK_BLOB_AWS_REGION OAK_BLOB_AWS_ENDPOINT OAK_BLOB_AZURE_CONTAINER OAK_CONSENSUS_JAR OAK_CONSENSUS_JAR_SHA256 OAK_JAVA_HOME OAK_CONSENSUS_INGRESS_AUTH $OAK_LAUNCH_CONFIG_KEYS"
MEMBERSHIP_KEYS="OAK_CLUSTER_SIZE OAK_VALIDATOR_HTTP_BASE_PORT OAK_VALIDATOR_HTTP_PORT_STEP AERON_CLUSTER_BASE_PORT"
# The blob store (by name; lib/blob-storage.sh): every member of a cluster reads and writes the same
# directory, bucket or container. Credentials are never recorded; they come from the environment.
BLOB_KEYS="OAK_BLOB_BACKEND OAK_BLOB_FILE_PATH OAK_BLOB_AWS_BUCKET OAK_BLOB_AWS_REGION OAK_BLOB_AWS_ENDPOINT OAK_BLOB_AZURE_CONTAINER"
# The consensus jar override (path and sha256): a member runs the jar its peers were launched with.
JAR_KEYS="OAK_CONSENSUS_JAR OAK_CONSENSUS_JAR_SHA256"
RUNTIME_KEYS="OAK_JAVA_HOME OAK_CONSENSUS_INGRESS_AUTH"
# Sharding, federation and GC (lib/launch-record.sh): a member runs its peers' configuration.
CONFIG_KEYS="$OAK_LAUNCH_CONFIG_KEYS"

usage() {
  cat <<EOF
Usage: $(basename "$0") start|stop|kill|restart|pause|resume <member-id>
       $(basename "$0") status [member-id]

  start    Launch one validator. Clears its Aeron media-driver dir first; cluster/archive
           state is kept so the member catches up from its peers.
  stop     Graceful stop: SIGTERM, wait up to STOP_WAIT_SECONDS (default $STOP_WAIT_SECONDS), then SIGKILL.
  kill     Hard crash: SIGKILL immediately (fault injection).
  restart  stop, then start.
  pause    Freeze the process (SIGSTOP): it holds its state but answers nothing (fault injection).
  resume   Continue a paused process (SIGCONT).
  status   Process and HTTP state for one member, or for all members.

Environment:
  CLUSTER_RUNTIME_ROOT  Runtime root (default: $CLUSTER_RUNTIME_ROOT)
  PID_DIR / LOG_DIR     Derived from CLUSTER_RUNTIME_ROOT unless set
  VALIDATOR_SCRIPT      Validator launcher (default: debug/run-validator-node.sh)
  STOP_ESCALATE         false = a stop that outlives STOP_WAIT_SECONDS fails instead of SIGKILL
Membership (size, ports, Aeron dirs), the sharding, federation and GC variables (OAK_SHARDING_*,
OAK_FEDERATION_*, OAK_GC_*), EXTRA_JAVA_OPTS (JVM options), the blob store (OAK_BLOB_BACKEND and
bucket/container, never credentials), the JDK, the ingress mode and the OAK_CONSENSUS_JAR override
(path and sha256) are read from \$PID_DIR/cluster-launch.env when present; your environment wins
for EXTRA_JAVA_OPTS only. Credentials always come from your environment.
EOF
}

# Record format (lib/launch-record.sh): KEY=VALUE, VALUE verbatim after the first '='. Read
# whole lines: `IFS='=' read key value` would drop a trailing '=' from the value.
EXTRA_JAVA_OPTS_SOURCE="environment"
apply_record_value() {
  local key="$1" value="$2" current
  case " $RECORD_KEYS " in *" $key "*) ;; *) return 0 ;; esac
  current="${!key:-}"
  if [ -z "$current" ]; then
    if [ -n "$value" ]; then
      export "$key=$value"
      if [ "$key" = "EXTRA_JAVA_OPTS" ]; then EXTRA_JAVA_OPTS_SOURCE="launch record"; fi
    fi
    return 0
  fi
  [ "$current" != "$value" ] || return 0
  case " $MEMBERSHIP_KEYS " in
    *" $key "*)
      echo "❌ $key=$current in your environment, but this cluster was launched with $key=$value"
      echo "   ($LAUNCH_RECORD). A member started with different membership cannot rejoin it."
      exit 1
      ;;
  esac
  case " $BLOB_KEYS " in
    *" $key "*)
      echo "❌ $key=$current in your environment, but this cluster was launched with $key=${value:-<unset>}"
      echo "   ($LAUNCH_RECORD). Members of one cluster share one blob store. Unset it, or stop the"
      echo "   whole cluster and relaunch it with start-cluster.sh."
      exit 1
      ;;
  esac
  case " $JAR_KEYS " in
    *" $key "*)
      echo "❌ $key=$current in your environment, but this cluster was launched with $key=${value:-<unset>}"
      echo "   ($LAUNCH_RECORD). A member must run the jar its peers run. Unset it, or stop the"
      echo "   whole cluster and relaunch it with start-cluster.sh."
      exit 1
      ;;
  esac
  case " $RUNTIME_KEYS " in
    *" $key "*)
      echo "❌ $key=$current in your environment, but this cluster was launched with $key=${value:-<unset>}"
      echo "   ($LAUNCH_RECORD). A member must run the JDK and ingress mode its peers run. Unset it, or"
      echo "   stop the whole cluster and relaunch it with start-cluster.sh."
      exit 1
      ;;
  esac
  case " $CONFIG_KEYS " in
    *" $key "*)
      echo "❌ $key=$current in your environment, but this cluster was launched with $key=${value:-<unset>}"
      echo "   ($LAUNCH_RECORD). A member must run the sharding, federation and GC configuration its peers"
      echo "   run. Unset it, or stop the whole cluster and relaunch it with start-cluster.sh."
      exit 1
      ;;
  esac
  if [ "$key" = "EXTRA_JAVA_OPTS" ]; then
    echo "⚠️  EXTRA_JAVA_OPTS in your environment differs from the launch record; using your environment."
    echo "   launched with: $value"
    echo "   environment:   $current"
    echo "   EXTRA_JAVA_OPTS holds JVM options only; validator settings come from the recorded variables."
  fi
}

load_launch_record() {
  [ -f "$LAUNCH_RECORD" ] || return 0
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in *=*) ;; *) continue ;; esac
    apply_record_value "${line%%=*}" "${line#*=}"
  done < "$LAUNCH_RECORD"
}

load_launch_record

# The validator API token (lib/validator-auth.sh): a member restarts with the token its peers were launched with.
record_value() { [ -f "$LAUNCH_RECORD" ] && awk -v k="$1" 'index($0, k "=") == 1 { print substr($0, length(k) + 2); exit }' "$LAUNCH_RECORD"; }
require_recorded_auth() {
  [ -f "$LAUNCH_RECORD" ] || return 0
  case "$(record_value OAK_VALIDATOR_AUTH)" in
    file)
      unset OAK_VALIDATOR_AUTH_TOKEN
      export OAK_VALIDATOR_AUTH_TOKEN_FILE="$(record_value OAK_VALIDATOR_AUTH_TOKEN_FILE)"
      if [ ! -s "$OAK_VALIDATOR_AUTH_TOKEN_FILE" ]; then
        echo "❌ This cluster was launched with the token in $OAK_VALIDATOR_AUTH_TOKEN_FILE, which is gone. A new token"
        echo "   would not match its peers'. Restore the file, or stop the whole cluster and relaunch it."
        exit 1
      fi
      ;;
    environment)
      if [ -z "${OAK_VALIDATOR_AUTH_TOKEN:-}" ]; then
        echo "❌ This cluster was launched with OAK_VALIDATOR_AUTH_TOKEN from the environment ($LAUNCH_RECORD)."
        echo "   Export the same value, or stop the whole cluster and relaunch it with start-cluster.sh."
        exit 1
      fi
      ;;
    *)
      echo "❌ This cluster was launched without a validator auth token ($LAUNCH_RECORD). A member restarted"
      echo "   now would require a token its peers do not send. Stop the whole cluster and relaunch it with"
      echo "   start-cluster.sh."
      exit 1
      ;;
  esac
}
require_recorded_auth

# A chain-backed validator (local, sepolia) refuses to start unless Aeron ingress is ml-dsa-65, and every member of a
# cluster needs the same ingress mode and keys. A chain-backed cluster launched before start-cluster.sh defaulted to
# ml-dsa-65 recorded ingress off (or nothing): none of its members can be restarted alone. Checked before start and
# restart only; stop, kill and status still work on such a cluster.
require_chain_ingress_auth() {
  [ -f "$LAUNCH_RECORD" ] || return 0
  local mode chain_mode="" recorded
  for mode in "${OAK_BLOCKCHAIN_MODE:-}" "${OAK_MIXED_MEMBER:+${OAK_MIXED_MEMBER_MODE:-}}"; do
    if oak_chain_backed_mode "$mode"; then chain_mode="$mode"; fi
  done
  recorded="$(record_value OAK_CONSENSUS_INGRESS_AUTH || true)"
  if [ -z "$chain_mode" ] || [ "$recorded" = "ml-dsa-65" ]; then
    return 0
  fi
  echo "❌ This cluster was launched in payment mode $chain_mode with Aeron ingress ${recorded:-off} ($LAUNCH_RECORD)."
  echo "   A $chain_mode validator refuses to start without OAK_CONSENSUS_INGRESS_AUTH=ml-dsa-65, and every member needs"
  echo "   the same ingress mode and keys, so no member can be restarted alone. Stop the whole cluster (stop-cluster.sh)"
  echo "   and relaunch it with start-cluster.sh, which defaults to ml-dsa-65 and creates the keys."
  exit 1
}

CLUSTER_SIZE="${OAK_CLUSTER_SIZE:-3}"
HTTP_BASE_PORT="${OAK_VALIDATOR_HTTP_BASE_PORT:-8090}"
HTTP_PORT_STEP="${OAK_VALIDATOR_HTTP_PORT_STEP:-2}"
OAK_ROOT="$(cd "$SCRIPT_DIR/../../../../.." && pwd)"
# Same mock defaults start-cluster.sh applies, so a restarted member matches its peers.
export OAK_ROOT CLUSTER_RUNTIME_ROOT PID_DIR LOG_DIR
export OAK_CLUSTER_SIZE="$CLUSTER_SIZE"
export OAK_BLOCKCHAIN_MODE="${OAK_BLOCKCHAIN_MODE:-mock}"
export OAK_RATE_LIMIT_ENABLED="${OAK_RATE_LIMIT_ENABLED:-false}"
export OAK_CLUSTER_ENV="${OAK_CLUSTER_ENV:-test}"
export OAK_CLUSTER_SESSION_TIMEOUT_SECONDS="${OAK_CLUSTER_SESSION_TIMEOUT_SECONDS:-30}"

member_port() { echo $((HTTP_BASE_PORT + ($1 * HTTP_PORT_STEP))); }
member_pid_file() { echo "$PID_DIR/validator-$1.pid"; }

read_pid() {
  if [ -f "$1" ]; then
    tr -d '[:space:]' < "$1" 2>/dev/null || true
  fi
}

is_alive() {
  [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null
}

# A pid file can outlive its process and the pid can be reused. Only signal a process whose
# command line names this member's store directory.
member_pid() {
  local node="$1" pid cmd
  pid="$(read_pid "$(member_pid_file "$node")")"
  is_alive "$pid" || return 0
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  case "$cmd" in
    *"$CLUSTER_RUNTIME_ROOT/validator-$node"*) echo "$pid" ;;
  esac
}

wait_gone() {
  local pid="$1" limit="$2" waited=0
  while is_alive "$pid" && [ "$waited" -lt "$limit" ]; do
    sleep 1
    waited=$((waited + 1))
  done
  ! is_alive "$pid"
}

port_listener_pid() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true
}

member_media_dir() {
  local node="$1" base
  if [ -n "${AERON_DIR_BASE:-}" ]; then
    base="${AERON_DIR_BASE%/}"
  elif [ -n "${AERON_RAMDISK_ROOT:-}" ]; then
    base="${AERON_RAMDISK_ROOT%/}/${OAK_CLUSTER_NAME:-single-cluster}/aeron-media"
  else
    base="$CLUSTER_RUNTIME_ROOT/validator-$node/aeron-media"
  fi
  echo "${base}-${node}-driver"
}

start_member() {
  local node="$1" pid_file pid port holder media start_log
  pid_file="$(member_pid_file "$node")"
  pid="$(member_pid "$node")"
  if [ -n "$pid" ]; then
    echo "• validator-$node already running (pid $pid)"
    return 0
  fi
  port="$(member_port "$node")"
  holder="$(port_listener_pid "$port")"
  if [ -n "$holder" ]; then
    echo "❌ validator-$node port :$port is held by pid $holder, which $CLUSTER_RUNTIME_ROOT does not track."
    echo "   It may belong to a cluster launched under another CLUSTER_RUNTIME_ROOT. Refusing to start."
    return 1
  fi
  if [ ! -x "$VALIDATOR_SCRIPT" ]; then
    echo "❌ Validator launcher not found or not executable: $VALIDATOR_SCRIPT"
    return 1
  fi

  rm -f "$pid_file"
  media="$(member_media_dir "$node")"
  if [ -d "$media" ]; then
    echo "• Clearing Aeron media-driver dir: $media"
    rm -rf "$media"
  fi

  start_log="$LOG_DIR/start-validator-$node.log"
  echo "• Starting validator-$node (member $node of $CLUSTER_SIZE, http :$port)"
  if [ -n "${EXTRA_JAVA_OPTS:-}" ]; then
    echo "  Extra JVM opts (${EXTRA_JAVA_OPTS_SOURCE}): $EXTRA_JAVA_OPTS"
  fi
  if [ -n "${OAK_CONSENSUS_JAR:-}" ]; then
    echo "  Consensus jar: $OAK_CONSENSUS_JAR (sha256 ${OAK_CONSENSUS_JAR_SHA256:-unpinned})"
  fi
  if [ -n "${OAK_JAVA_HOME:-}" ]; then
    echo "  Java: $OAK_JAVA_HOME"
    java_major="$(oak_java_major "$(oak_java_version "$OAK_JAVA_HOME")")"
    if [ "$java_major" != "$OAK_JAVA_MAJOR" ]; then
      echo "  ⚠️  The cluster was started on JDK ${java_major:-unknown}, not $OAK_JAVA_MAJOR; restart the whole cluster to move it."
    fi
  fi
  if ! oak_detach "$pid_file" "$start_log" "$VALIDATOR_SCRIPT" "$node"; then
    echo "❌ Launch failed for validator-$node; see $start_log"
    return 1
  fi
  pid="$(read_pid "$pid_file")"
  sleep 1
  if ! is_alive "$pid"; then
    echo "❌ validator-$node exited immediately (pid ${pid:-unknown}). Last launcher output:"
    tail -n 20 "$start_log" 2>/dev/null | sed 's/^/   /' || true
    rm -f "$pid_file"
    return 1
  fi
  echo "✅ validator-$node launched (pid $pid). Log: $LOG_DIR/validator-$node.log"
}

stop_member() {
  local node="$1" signal="$2" pid pid_file waited=0
  pid_file="$(member_pid_file "$node")"
  pid="$(member_pid "$node")"
  if [ -z "$pid" ]; then
    echo "• validator-$node is not running"
    rm -f "$pid_file"
    return 0
  fi

  if [ "$signal" = "KILL" ]; then
    echo "• Hard-killing validator-$node (pid $pid, SIGKILL)"
    kill -9 "$pid" 2>/dev/null || true
    if ! wait_gone "$pid" "$KILL_WAIT_SECONDS"; then
      echo "❌ validator-$node (pid $pid) survived SIGKILL for ${KILL_WAIT_SECONDS}s"
      return 1
    fi
    rm -f "$pid_file"
    echo "✅ validator-$node killed"
    return 0
  fi

  echo "• Stopping validator-$node (pid $pid, SIGTERM; waiting up to ${STOP_WAIT_SECONDS}s)"
  kill "$pid" 2>/dev/null || true
  while is_alive "$pid" && [ "$waited" -lt "$STOP_WAIT_SECONDS" ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if is_alive "$pid" && [ "$STOP_ESCALATE" = "false" ]; then
    echo "❌ validator-$node (pid $pid) did not exit within ${STOP_WAIT_SECONDS}s of SIGTERM (STOP_ESCALATE=false: not killing)"
    return 1
  fi
  if is_alive "$pid"; then
    echo "⚠️  validator-$node still running after ${STOP_WAIT_SECONDS}s; sending SIGKILL"
    kill -9 "$pid" 2>/dev/null || true
    if ! wait_gone "$pid" "$KILL_WAIT_SECONDS"; then
      echo "❌ validator-$node (pid $pid) survived SIGKILL for ${KILL_WAIT_SECONDS}s"
      return 1
    fi
  fi
  rm -f "$pid_file"
  echo "✅ validator-$node stopped (${waited}s)"
}

# SIGSTOP / SIGCONT, only to a process whose command line names this member's store (member_pid).
signal_member() {
  local node="$1" signal="$2" pid state
  pid="$(member_pid "$node")"
  if [ -z "$pid" ]; then
    echo "❌ validator-$node is not running; nothing to $( [ "$signal" = STOP ] && echo pause || echo resume )"
    return 1
  fi
  kill "-$signal" "$pid" 2>/dev/null || true
  sleep 0.2
  state="$(ps -p "$pid" -o stat= 2>/dev/null | tr -d '[:space:]' || true)"
  if [ "$signal" = "STOP" ]; then
    case "$state" in
      T*) echo "✅ validator-$node paused (pid $pid, SIGSTOP)"; return 0 ;;
      *) echo "❌ validator-$node (pid $pid) is not stopped after SIGSTOP (state ${state:-gone})"; return 1 ;;
    esac
  fi
  case "$state" in
    T*|'') echo "❌ validator-$node (pid $pid) did not continue after SIGCONT (state ${state:-gone})"; return 1 ;;
    *) echo "✅ validator-$node resumed (pid $pid, SIGCONT)"; return 0 ;;
  esac
}

status_member() {
  local node="$1" pid port code state
  pid="$(member_pid "$node")"
  port="$(member_port "$node")"
  code="$(curl -s -o /dev/null --max-time 2 -w '%{http_code}' "http://127.0.0.1:$port/health/local" 2>/dev/null || true)"
  code="${code:-000}"
  if [ -n "$pid" ] && [ "$code" = "200" ]; then
    state=UP
  elif [ -n "$pid" ]; then
    state=STARTING
  elif [ "$code" = "200" ]; then
    state=UNTRACKED
  else
    state=DOWN
  fi
  echo "validator-$node state=$state pid=${pid:--} port=$port http=$code"
}

require_member() {
  local node="${1:-}"
  case "$node" in
    ''|*[!0-9]*)
      echo "❌ Expected a member id (0-$((CLUSTER_SIZE - 1)))"
      usage
      exit 1
      ;;
  esac
  if [ "$node" -ge "$CLUSTER_SIZE" ]; then
    echo "❌ Member $node is outside this ${CLUSTER_SIZE}-member cluster (ids 0-$((CLUSTER_SIZE - 1)))"
    exit 1
  fi
}

action="${1:-}"
case "$action" in
  start)
    require_member "${2:-}"
    require_chain_ingress_auth
    start_member "$2"
    ;;
  stop)
    require_member "${2:-}"
    stop_member "$2" TERM
    ;;
  kill)
    require_member "${2:-}"
    stop_member "$2" KILL
    ;;
  restart)
    require_member "${2:-}"
    require_chain_ingress_auth
    stop_member "$2" TERM
    start_member "$2"
    ;;
  pause)
    require_member "${2:-}"
    signal_member "$2" STOP
    ;;
  resume)
    require_member "${2:-}"
    signal_member "$2" CONT
    ;;
  status)
    if [ -n "${2:-}" ]; then
      require_member "$2"
      status_member "$2"
    else
      node=0
      while [ "$node" -lt "$CLUSTER_SIZE" ]; do
        status_member "$node"
        node=$((node + 1))
      done
    fi
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage
    exit 1
    ;;
esac
