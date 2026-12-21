# The OAK workspace a launcher and its validators share (sourced; bash 3.2). The validator launchers
# (mock and sepolia debug/run-validator-node.sh) and the cluster launchers resolve the workspace, its .env.local and
# the consensus jar through these functions, so a launcher prepares keys from the jar and environment its validators
# will run with.

# oak_workspace_root START_DIR: $OAK_ROOT when it holds jackrabbit-oak, else the nearest ancestor of START_DIR that
# does; else nothing.
oak_workspace_root() {
  local cursor="$1"
  if [ -n "${OAK_ROOT:-}" ] && [ -d "${OAK_ROOT}/jackrabbit-oak" ]; then
    echo "$OAK_ROOT"
    return 0
  fi
  while [ -n "$cursor" ] && [ "$cursor" != "/" ] && [ "$cursor" != "." ]; do
    if [ -d "$cursor/jackrabbit-oak" ]; then
      echo "$cursor"
      return 0
    fi
    cursor="$(dirname "$cursor")"
  done
  echo ""
}

# oak_workspace_env_load ROOT: exports every assignment in ROOT/.env.local (set -a), as the validators do before they
# start. Nothing when ROOT is empty or has no .env.local.
oak_workspace_env_load() {
  [ -n "${1:-}" ] && [ -f "$1/.env.local" ] || return 0
  set -a
  # shellcheck disable=SC1091
  source "$1/.env.local"
  set +a
}

# oak_version ROOT: the Oak SNAPSHOT version in ROOT/jackrabbit-oak/oak-parent/pom.xml, else 1.91-SNAPSHOT.
oak_version() {
  local pom_file="$1/jackrabbit-oak/oak-parent/pom.xml"
  if [ -n "${1:-}" ] && [ -f "$pom_file" ]; then
    grep -m1 '<version>.*SNAPSHOT</version>' "$pom_file" | sed 's/.*<version>\(.*\)<\/version>.*/\1/' | tr -d ' '
  else
    echo "1.91-SNAPSHOT"
  fi
}

# oak_consensus_jar_candidates ROOT SCRIPT_BASE VERSION: where the workspace consensus jar is looked for, in order:
# under the workspace ROOT, under SCRIPT_BASE (the validators pass "$SCRIPT_DIR/../../..") and under the current
# directory, each as oak-segment-consensus.jar and then oak-segment-consensus-VERSION-standalone.jar.
oak_consensus_jar_candidates() {
  local root="$1" base="$2" version="$3" dir target
  for dir in "$root" "$base" "."; do
    [ -n "$dir" ] || continue
    target="$dir/jackrabbit-oak/oak-segment-consensus/target"
    echo "$target/oak-segment-consensus.jar"
    echo "$target/oak-segment-consensus-${version}-standalone.jar"
  done
}

# oak_consensus_jar_search ROOT SCRIPT_BASE VERSION: the first candidate that exists, as an absolute path; returns 1
# when there is none. OAK_CONSENSUS_JAR, when set, overrides this search (callers check it first).
oak_consensus_jar_search() {
  local candidate
  while IFS= read -r candidate; do
    if [ -f "$candidate" ]; then
      echo "$(cd "$(dirname "$candidate")" && pwd)/$(basename "$candidate")"
      return 0
    fi
  done <<EOF
$(oak_consensus_jar_candidates "$1" "$2" "$3")
EOF
  return 1
}
