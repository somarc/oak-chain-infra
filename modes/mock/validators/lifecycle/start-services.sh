#!/bin/bash
# Starts the mock cluster's support services, each in its own session (lib/detach.sh) so it outlives
# the shell or agent that started it: sleep prevention (caffeinate), the validator failure watchdog
# and the load bottleneck observer. Safe to run against a running cluster: a service that is up is
# left alone. start-cluster.sh runs it after launching the validators; the mock console runs it to
# bring back services that died.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLUSTER_RUNTIME_ROOT="${CLUSTER_RUNTIME_ROOT:-$HOME/oak-chain}"
export PID_DIR="${PID_DIR:-$CLUSTER_RUNTIME_ROOT/pids}"
export LOG_DIR="${LOG_DIR:-$CLUSTER_RUNTIME_ROOT/logs}"
export OAK_CLUSTER_SIZE="${OAK_CLUSTER_SIZE:-3}"

caffeinate=true
watchdog=true
observer=true
for arg in "$@"; do
  case "$arg" in
    --no-caffeinate) caffeinate=false ;;
    --no-watchdog) watchdog=false ;;
    --no-load-observer) observer=false ;;
    -h | --help)
      echo "Usage: $(basename "$0") [--no-caffeinate] [--no-watchdog] [--no-load-observer]"
      exit 0
      ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

status=0
run() {
  local label="$1" script="$2"
  shift 2
  if [ ! -x "$script" ]; then
    echo "• $label: not installed ($script)"
    return 0
  fi
  "$script" "$@" 2>&1 | sed "s/^/• $label: /" || status=1
}

[ "$caffeinate" = "true" ] && run "sleep guard" "$SCRIPT_DIR/prevent-sleep.sh" start
[ "$watchdog" = "true" ] && WATCHDOG_INTERVAL_SECONDS="${WATCHDOG_INTERVAL_SECONDS:-5}" \
  run "watchdog" "$SCRIPT_DIR/../monitoring/validator-failure-watchdog.sh" --start
[ "$observer" = "true" ] && OBSERVER_INTERVAL_SECONDS="${OBSERVER_INTERVAL_SECONDS:-5}" \
  run "observer" "$SCRIPT_DIR/../monitoring/load-bottleneck-observer.sh" --start
exit "$status"
