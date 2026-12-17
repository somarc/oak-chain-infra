# ML-DSA-65 keys for Aeron ingress authentication of a mock cluster (sourced; bash 3.2; needs java-runtime.sh).
#
# oak_ingress_keys_ensure ROOT JAR NODE... : creates each member's identity, ROOT/validator-N/pq-identity.properties,
# when it is missing (ValidatorPqIdentity in JAR), then rebuilds ROOT/pq-trusted-keys.txt from all of them, so it
# lists exactly this membership's keys. The validators read both by default (oak-segment-consensus IngressAuth).
oak_ingress_keys_ensure() {
  local root="$1" jar_file="$2" trusted line node
  shift 2
  trusted="$root/pq-trusted-keys.txt"
  if [ ! -f "$jar_file" ]; then
    echo "❌ Ingress auth: missing $jar_file"
    return 1
  fi
  mkdir -p "$root" && : > "$trusted.tmp" || return 1
  for node in "$@"; do
    mkdir -p "$root/validator-$node"
    # The tool prints the member's trusted-keys line last; log lines may come before it.
    line="$("$(oak_java_bin)" -cp "$jar_file" org.apache.jackrabbit.oak.segment.consensus.security.ValidatorPqIdentity \
      "$root/validator-$node/pq-identity.properties" "validator-$node" 2>/dev/null | tail -n 1)"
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
