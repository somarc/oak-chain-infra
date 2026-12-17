# Validator API token of the local clusters (sourced; bash 3.2).
#
# A validator with a token (OAK_VALIDATOR_AUTH_TOKEN) answers 401 unless the Authorization header carries it, on every
# route but /health, /health/{local,deep,cluster} and /v1/ops/snapshots/{health,runtime,storage}; validators send it
# to each other, and the OPS proxy gets it as OPS_UPSTREAM_AUTH_TOKEN. All clusters
# this user runs on this host share one token, kept in OAK_VALIDATOR_AUTH_TOKEN_FILE (default
# ~/.config/oak-chain/validator-auth-token, mode 0600) and created by the first launch, so scripts that talk to
# several clusters need no per-cluster mapping. An exported OAK_VALIDATOR_AUTH_TOKEN wins: that is how validators on
# several hosts share one token.
#
# The token never goes into a -D flag, a command line, a config file, the launch record or a log. Validators inherit it
# from the environment (their config holds only $[env:OAK_VALIDATOR_AUTH_TOKEN]); scripts call validators through
# oak_vcurl, which hands curl a 0600 config file holding the header.
# Use oak_vcurl only for validator and OPS proxy URLs, never for a chain RPC or any other host.

OAK_AUTH_DEFAULT_TOKEN_FILE="$HOME/.config/oak-chain/validator-auth-token"

oak_auth_say() { echo "$*" >&2; }

oak_auth_token_file() { echo "${OAK_VALIDATOR_AUTH_TOKEN_FILE:-$OAK_AUTH_DEFAULT_TOKEN_FILE}"; }

# oak_auth_ensure: export OAK_VALIDATOR_AUTH_TOKEN, creating the token file when neither it nor the variable exists,
# and OAK_VALIDATOR_AUTH_CURLRC for oak_vcurl. Launchers call it.
oak_auth_ensure() { oak_auth_load_ create; }

# oak_auth_load: the same without creating a token; scripts that only talk to running clusters call it. Without a
# token file or variable it leaves curl unauthenticated (a cluster launched without a token).
oak_auth_load() { oak_auth_load_ ""; }

oak_auth_load_() {
  local file dir curlrc escaped
  file="$(oak_auth_token_file)"
  if [ -n "${OAK_VALIDATOR_AUTH_TOKEN:-}" ]; then
    OAK_AUTH_SOURCE=environment
  else
    if [ ! -s "$file" ]; then
      [ "$1" = create ] || return 0
      if ! (umask 077 && mkdir -p "$(dirname "$file")" && openssl rand -hex 32 > "$file"); then
        oak_auth_say "❌ Could not create the validator auth token at $file"
        return 1
      fi
    fi
    if [ -n "$(find "$file" \( -perm -004 -o -perm -040 \) 2>/dev/null)" ]; then
      oak_auth_say "❌ $file is readable by other users. Run: chmod 600 \"$file\" (or delete it to get a new token)."
      return 1
    fi
    OAK_VALIDATOR_AUTH_TOKEN="$(tr -d '[:space:]' < "$file")"
    export OAK_VALIDATOR_AUTH_TOKEN
    OAK_AUTH_SOURCE=file
  fi
  dir="$(dirname "$file")"
  curlrc="$dir/validator-auth.curlrc"
  escaped="$(printf '%s' "$OAK_VALIDATOR_AUTH_TOKEN" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g')"
  if ! (umask 077 && mkdir -p "$dir" && printf 'header = "Authorization: %s"\n' "$escaped" > "$curlrc.$$" \
    && mv -f "$curlrc.$$" "$curlrc"); then
    rm -f "$curlrc.$$"
    oak_auth_say "❌ Could not write $curlrc"
    return 1
  fi
  export OAK_VALIDATOR_AUTH_CURLRC="$curlrc"
}

# oak_auth_describe: where the token came from (after oak_auth_ensure), never the token.
oak_auth_describe() {
  case "${OAK_AUTH_SOURCE:-}" in
    environment) echo "OAK_VALIDATOR_AUTH_TOKEN (environment)" ;;
    file) oak_auth_token_file ;;
    *) echo "none" ;;
  esac
}

# oak_auth_record_pairs: launch-record pairs naming the token's source (file or environment) and file, never the
# token. member.sh restarts a member from the same source.
oak_auth_record_pairs() {
  echo "OAK_VALIDATOR_AUTH=${OAK_AUTH_SOURCE:-none}"
  echo "OAK_VALIDATOR_AUTH_TOKEN_FILE=$(oak_auth_token_file)"
}

# oak_auth_refuse_token_java_opts OPTS: a token passed as -Doak.validator.auth.token would show up in `ps`.
oak_auth_refuse_token_java_opts() {
  case " ${1:-} " in
    *-Doak.validator.auth.token=*)
      oak_auth_say "❌ EXTRA_JAVA_OPTS sets oak.validator.auth.token, which would show the token in ps."
      oak_auth_say "   Remove it; the launchers pass OAK_VALIDATOR_AUTH_TOKEN through the environment."
      return 1
      ;;
  esac
  return 0
}

# oak_vcurl ARGS...: curl for validator and OPS proxy URLs, with the token when there is one.
oak_vcurl() {
  if [ -n "${OAK_VALIDATOR_AUTH_CURLRC:-}" ]; then
    curl --config "$OAK_VALIDATOR_AUTH_CURLRC" "$@"
  else
    curl "$@"
  fi
}
