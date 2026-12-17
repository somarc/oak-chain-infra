# Enterprise-federation 3x2 topology helpers (sourced; bash 3.2).
#
# The federation topology runs two disposable 3-member clusters under one federation root
# ($FED_3X2_ROOT, default $HOME/oak-chain-federation/3x2). That root must never be, contain, or
# sit under a protected live root ($HOME/oak-chain plus OAK_PROTECTED_ROOTS, see root-guard.sh):
# the long-lived user cluster there is never touched by this topology.
#
# The root holds the directory file every validator reads (OAK_FEDERATION_DIRECTORY_FILE). It must be an
# absolute path without whitespace (it is also word-split by the scripts that list the clusters' paths).
#
# Blob storage: each federation cluster has its own bucket/container (FED_3X2_A_BLOB_* and
# FED_3X2_B_BLOB_*, mapped by config/fed-3x2-cluster-{a,b}.env), distinct from each other and from
# the store in your shell's OAK_BLOB_* (the long-lived cluster's). Backend and credentials are shared.

FED_3X2_DEFAULT_ROOT_SUFFIX="oak-chain-federation/3x2"

# shellcheck source=blob-storage.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/blob-storage.sh"

# Physical form of a path that may not exist yet: resolve the nearest existing ancestor.
fed_3x2_physical_path() {
  local p="$1" rest="" phys
  while [ -n "$p" ] && [ "$p" != "/" ] && [ ! -d "$p" ]; do
    rest="/${p##*/}$rest"
    p="${p%/*}"
  done
  [ -n "$p" ] || p="/"
  phys="$(cd "$p" 2>/dev/null && pwd -P || echo "$p")"
  [ "$phys" = "/" ] && phys=""
  echo "$phys$rest"
}

fed_3x2_strip_slashes() {
  local p="$1"
  while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p="${p%/}"; done
  echo "$p"
}

# Protected roots, one per line: $HOME/oak-chain plus OAK_PROTECTED_ROOTS (colon separated).
fed_3x2_protected_roots() {
  local extra r
  echo "$HOME/oak-chain"
  extra="${OAK_PROTECTED_ROOTS:-}"
  while [ -n "$extra" ]; do
    r="${extra%%:*}"
    [ -n "$r" ] && echo "$r"
    if [ "$r" = "$extra" ]; then break; fi
    extra="${extra#*:}"
  done
}

# fed_3x2_root_problem ROOT: prints why ROOT is unusable and returns 0; returns 1 when it is fine.
fed_3x2_root_problem() {
  local root="$1" form p pform IFS=$'\n'
  if [ -z "$root" ]; then echo "the federation root is empty"; return 0; fi
  case "$root" in
    /*) ;;
    *) echo "the federation root must be an absolute path: $root"; return 0 ;;
  esac
  case "$root" in
    *[[:space:]]*) echo "the federation root must not contain whitespace: $root"; return 0 ;;
  esac
  case "/$root/" in
    */../* | */./*) echo "the federation root must not contain . or .. components: $root"; return 0 ;;
  esac
  root="$(fed_3x2_strip_slashes "$root")"
  if [ "$root" = "/" ] || [ "$root" = "$(fed_3x2_strip_slashes "$HOME")" ]; then
    echo "the federation root must be a dedicated directory, not $root"
    return 0
  fi
  for p in $(fed_3x2_protected_roots); do
    p="$(fed_3x2_strip_slashes "$p")"
    for form in "$root" "$(fed_3x2_physical_path "$root")"; do
      for pform in "$p" "$(fed_3x2_physical_path "$p")"; do
        [ -n "$pform" ] || continue
        case "$form/" in
          "$pform/"*)
            echo "the federation root $root is (or is under) the protected live root $p"
            return 0
            ;;
        esac
        case "$pform/" in
          "$form/"*)
            echo "the federation root $root contains the protected live root $p"
            return 0
            ;;
        esac
      done
    done
  done
  return 1
}

# fed_3x2_require_safe_root ROOT: refuse (return 1, reason on stderr) an unusable federation root.
fed_3x2_require_safe_root() {
  local problem
  if problem="$(fed_3x2_root_problem "$1")"; then
    echo "❌ Refusing federation 3x2: $problem" >&2
    echo "   Set FED_3X2_ROOT to a disposable absolute path outside \$HOME/oak-chain (default: \$HOME/$FED_3X2_DEFAULT_ROOT_SUFFIX)." >&2
    return 1
  fi
  return 0
}

# fed_3x2_require_cluster_root FED_ROOT CLUSTER_ROOT LABEL: the cluster root must be FED_ROOT/cluster-LABEL.
fed_3x2_require_cluster_root() {
  local fed_root expected actual
  fed_root="$(fed_3x2_strip_slashes "$1")"
  actual="$(fed_3x2_strip_slashes "$2")"
  expected="$fed_root/cluster-$3"
  if [ "$actual" != "$expected" ]; then
    echo "❌ Refusing federation 3x2: cluster $3 runtime root is $actual, expected $expected" >&2
    return 1
  fi
  fed_3x2_require_safe_root "$actual"
}

# fed_3x2_load_cluster_env CONFIG_DIR LABEL: source mock.env and fed-3x2-cluster-LABEL.env
# with auto-export (as the 3x2 wrappers do), then verify that every path the lifecycle scripts will
# act on lies under the federation root. Returns 1 on any refusal; call it in a subshell.
fed_3x2_load_cluster_env() {
  local config_dir="$1" label="$2" cfg
  case "$label" in
    a | b) ;;
    *) echo "❌ Unknown federation cluster '$label' (expected a or b)" >&2; return 1 ;;
  esac
  set -a
  for cfg in "$config_dir/mock.env" "$config_dir/fed-3x2-cluster-$label.env"; do
    if [ ! -f "$cfg" ]; then
      set +a
      echo "❌ Missing config file: $cfg" >&2
      return 1
    fi
    # shellcheck disable=SC1090
    if ! source "$cfg"; then
      set +a
      return 1
    fi
  done
  set +a
  fed_3x2_require_cluster_root "${FED_3X2_ROOT:-}" "${CLUSTER_RUNTIME_ROOT:-}" "$label" || return 1
  if [ "${PID_DIR:-}" != "$CLUSTER_RUNTIME_ROOT/pids" ] || [ "${LOG_DIR:-}" != "$CLUSTER_RUNTIME_ROOT/logs" ]; then
    echo "❌ Refusing federation 3x2: PID_DIR/LOG_DIR of cluster $label are not under $CLUSTER_RUNTIME_ROOT" >&2
    return 1
  fi
  return 0
}

# fed_3x2_require_blob_stores CONFIG_DIR: both clusters' blob stores are configured, set through their
# own overrides, and distinct from each other and from the shell's OAK_BLOB_* store. Without a cloud
# store each cluster uses the file store under its own runtime root. Names variables only. Run it
# from the shell the topology is started from (before any pack is sourced).
fed_3x2_require_blob_stores() {
  local config_dir="$1" label upper var override missing="" facts id name base_id base_name
  local -a entries=()
  case "${OAK_BLOB_BACKEND:-}" in
    aws) var="BLOB_AWS_BUCKET" ;;
    azure) var="BLOB_AZURE_CONTAINER" ;;
    "" | file) var="" ;;
    *) oak_blob_require; return 1 ;;
  esac
  if [ -n "$var" ]; then
    for upper in A B; do
      override="FED_3X2_${upper}_${var}"
      [ -n "${!override:-}" ] || missing="$missing $override"
    done
  fi
  if [ -n "$missing" ]; then
    oak_blob_say "❌ Federation 3x2 needs a blob store per cluster. Missing:$missing"
    oak_blob_say "   Each cluster gets its own ${var#BLOB_} (never the one of your shell's OAK_BLOB_* store)."
    return 1
  fi
  for label in a b; do
    facts="$(
      fed_3x2_load_cluster_env "$config_dir" "$label" || exit 1
      oak_blob_default_local "$CLUSTER_RUNTIME_ROOT"
      oak_blob_require || exit 1
      printf '%s\t%s\n' "$(oak_blob_identity)" "$(oak_blob_store_name)"
    )" || return 1
    IFS=$'\t' read -r id name <<<"$facts"
    entries+=("federation cluster $label" "$id" "$name")
  done
  if [ -n "${OAK_BLOB_AWS_BUCKET:-}${OAK_BLOB_AZURE_CONTAINER:-}" ]; then
    base_id="$(oak_blob_identity)"
    base_name="$(oak_blob_store_name)"
    entries+=("your shell's OAK_BLOB_* store" "$base_id" "$base_name")
  fi
  oak_blob_require_distinct "${entries[@]}"
}

# fed_3x2_require_jar: OAK_CONSENSUS_JAR must name an existing jar by absolute path.
fed_3x2_require_jar() {
  if [ -z "${OAK_CONSENSUS_JAR:-}" ]; then
    echo "❌ OAK_CONSENSUS_JAR is required: the absolute path of the oak-segment-consensus jar built from" >&2
    echo "   jackrabbit-oak feature/enterprise-federation (the default workspace jar is never used here)." >&2
    return 1
  fi
  case "$OAK_CONSENSUS_JAR" in
    /*) ;;
    *) echo "❌ OAK_CONSENSUS_JAR must be an absolute path: $OAK_CONSENSUS_JAR" >&2; return 1 ;;
  esac
  if [ ! -f "$OAK_CONSENSUS_JAR" ]; then
    echo "❌ OAK_CONSENSUS_JAR does not exist: $OAK_CONSENSUS_JAR" >&2
    return 1
  fi
  return 0
}

# GC overrides for federation cluster B (tests/routing/federation-3x2-gc.sh). config/fed-3x2-cluster-b.env
# applies fed_3x2_gc_settings "$FED_3X2_B_GC": OAK_GC_* variables, which the launcher writes into each member's
# config and start-cluster.sh records in the launch record, and -Doak.gc.backoff (Oak's own JVM option), which
# goes into EXTRA_JAVA_OPTS. Cluster A always keeps the runtime defaults. The test profile runs tail GC every
# minute, full GC every two, with Oak's backoff and size-delta guards off, and binary GC marking every minute
# with a one-minute grace and a 30 s delete delay.
FED_3X2_GC_TEST_PROFILE="OAK_GC_TAIL_INTERVAL_MS=60000 OAK_GC_FULL_INTERVAL_MS=120000 OAK_GC_ESTIMATION_SIZE_DELTA_BYTES=0 OAK_GC_BINARY_INTERVAL_MS=60000 OAK_GC_BINARY_GRACE_MS=60000 OAK_GC_BINARY_DELETE_DELAY_MS=30000"
FED_3X2_GC_TEST_JAVA_OPTS="-Doak.gc.backoff=0"

# fed_3x2_gc_settings VALUE: print the settings VALUE stands for, space separated: nothing for "", the test
# profile (FED_3X2_GC_TEST_PROFILE and FED_3X2_GC_TEST_JAVA_OPTS) for "test", otherwise VALUE itself. Each
# setting must be OAK_GC_<NAME>=<value> for a GC variable the launcher reads, or -Doak.gc.backoff=<value>
# (no quotes, spaces or shell characters); anything else is refused.
fed_3x2_gc_settings() {
  local value="$1" token out=""
  local pattern='^(OAK_GC_(ENABLED|TAIL_INTERVAL_MS|FULL_INTERVAL_MS|RETAINED_GENERATIONS|FORCE_TIMEOUT_SECONDS|ESTIMATION_SIZE_DELTA_BYTES|MEMORY_THRESHOLD_PERCENT|BINARY_ENABLED|BINARY_INTERVAL_MS|BINARY_GRACE_MS|BINARY_DELETE_DELAY_MS)|-Doak\.gc\.backoff)=[A-Za-z0-9._-]+$'
  local -a tokens=()
  if [ "$value" = "test" ]; then value="$FED_3X2_GC_TEST_PROFILE $FED_3X2_GC_TEST_JAVA_OPTS"; fi
  read -r -a tokens <<<"$value" || true
  for token in ${tokens[@]+"${tokens[@]}"}; do
    if ! [[ "$token" =~ $pattern ]]; then
      echo "❌ Refusing federation 3x2: GC setting '$token' is not OAK_GC_<NAME>=<value> or -Doak.gc.backoff=<value> (FED_3X2_B_GC)" >&2
      return 1
    fi
    out="${out:+$out }$token"
  done
  printf '%s' "$out"
}

# fed_3x2_refuse_old_gc_variable: FED_3X2_B_GC_JAVA_OPTS carried -Doak.gc.* options, which validators no
# longer read; refuse it rather than launch cluster B without the GC settings it asks for.
fed_3x2_refuse_old_gc_variable() {
  if [ -n "${FED_3X2_B_GC_JAVA_OPTS:-}" ]; then
    echo "❌ Refusing federation 3x2: FED_3X2_B_GC_JAVA_OPTS is replaced by FED_3X2_B_GC (test, or OAK_GC_<NAME>=<value>" >&2
    echo "   settings and -Doak.gc.backoff=<value>). Unset FED_3X2_B_GC_JAVA_OPTS." >&2
    return 1
  fi
  return 0
}
