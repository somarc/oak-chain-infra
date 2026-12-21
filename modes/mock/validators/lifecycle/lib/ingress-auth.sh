# ML-DSA-65 keys for Aeron ingress authentication of a cluster (sourced; bash 3.2; needs java-runtime.sh).
# shellcheck source=workspace.sh
source "$(dirname "${BASH_SOURCE[0]}")/workspace.sh"

# oak_ingress_keys_ensure [--workspace WORKSPACE] ROOT JAR NODE... : creates each member's identity,
# ROOT/validator-N/pq-identity.properties, when it is missing (ValidatorPqIdentity in JAR), then rebuilds
# ROOT/pq-trusted-keys.txt from all of them, so it lists exactly this membership's keys. The validators read both by
# default (oak-segment-consensus IngressAuth).
#
# The tool seals a new identity with VALIDATOR_WALLET_PASSPHRASE, which the validator later needs to open it. A
# validator launcher loads WORKSPACE/.env.local (oak_workspace_env_load) before it starts, so with --workspace the
# tool runs with that file loaded the same way: a passphrase kept only in .env.local seals the identity, as it would
# have sealed one the validator created itself. WORKSPACE may be empty (no workspace, no .env.local).
oak_ingress_keys_ensure() {
  local workspace="" root jar_file trusted line node
  if [ "${1:-}" = "--workspace" ]; then
    workspace="$2"
    shift 2
  fi
  root="$1"
  jar_file="$2"
  shift 2
  trusted="$root/pq-trusted-keys.txt"
  if [ ! -f "$jar_file" ]; then
    echo "❌ Ingress auth: missing $jar_file"
    return 1
  fi
  mkdir -p "$root" && : > "$trusted.tmp" || return 1
  for node in "$@"; do
    mkdir -p "$root/validator-$node"
    # The tool prints the member's trusted-keys line last; log lines (and anything .env.local prints) come before it.
    line="$(
      [ -z "$workspace" ] || oak_workspace_env_load "$workspace" >&2
      "$(oak_java_bin)" -cp "$jar_file" org.apache.jackrabbit.oak.segment.consensus.security.ValidatorPqIdentity \
        "$root/validator-$node/pq-identity.properties" "validator-$node" 2>/dev/null | tail -n 1
    )"
    case "$line" in
      "validator-$node "?*) printf '%s\n' "$line" >> "$trusted.tmp" ;;
      *)
        rm -f "$trusted.tmp"
        echo "❌ Ingress auth: no ML-DSA-65 identity for validator-$node (does $jar_file have ValidatorPqIdentity?)"
        return 1
        ;;
    esac
  done
  mv "$trusted.tmp" "$trusted"
  echo "• Ingress auth: ML-DSA-65, $# members trusted ($trusted)"
}

# oak_chain_backed_mode MODE: succeeds when payment mode MODE is chain-backed (anything but mock or blank), read the
# way the validator reads it (BlockchainConfig.Mode.fromString: lower case, trimmed), so Mock is mock and Local is
# local. A chain-backed validator refuses to start unless ingress is ml-dsa-65.
oak_chain_backed_mode() {
  local mode
  mode="$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
  [ -n "$mode" ] && [ "$mode" != "mock" ]
}
