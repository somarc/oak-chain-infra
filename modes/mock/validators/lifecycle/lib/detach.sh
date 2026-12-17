# Detached launch for the mock cluster's long-running processes (sourced; bash 3.2).
#
# oak_detach PID_FILE LOG_FILE CMD... : run CMD in its own session, stdin from /dev/null and output
# appended to LOG_FILE, and write its pid to PID_FILE. A new session keeps it alive when the shell,
# terminal or agent session that launched it goes away; nohup alone does not (a process-group kill
# still reaches it). Uses setsid where it exists, else a python3 double fork (macOS has no setsid).
# Returns 1 when the pid file is not written within 5 seconds.
oak_detach() {
  local pid_file="$1" log_file="$2" remaining=50
  shift 2
  mkdir -p "$(dirname "$pid_file")" "$(dirname "$log_file")"
  rm -f "$pid_file"
  if command -v setsid >/dev/null 2>&1; then
    setsid "$@" >>"$log_file" 2>&1 < /dev/null &
    echo $! > "$pid_file"
    return 0
  fi
  python3 - "$pid_file" "$log_file" "$@" <<'PY'
import os
import sys

pid_file, log_file, cmd = sys.argv[1], sys.argv[2], sys.argv[3:]
if os.fork() > 0:
    os._exit(0)
os.setsid()
pid = os.fork()
if pid > 0:
    with open(pid_file, "w", encoding="utf-8") as handle:
        handle.write(f"{pid}\n")
    os._exit(0)
devnull = os.open(os.devnull, os.O_RDONLY)
os.dup2(devnull, 0)
with open(log_file, "ab", buffering=0) as log:
    os.dup2(log.fileno(), 1)
    os.dup2(log.fileno(), 2)
os.execvp(cmd[0], cmd)
PY
  while [ "$remaining" -gt 0 ] && [ ! -s "$pid_file" ]; do
    sleep 0.1
    remaining=$((remaining - 1))
  done
  [ -s "$pid_file" ]
}
