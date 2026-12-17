# Blob storage of the local validators (sourced; bash 3.2).
#
# Validators keep binaries in one store per cluster: a directory every member on this host shares,
# one cloud bucket (AWS S3, Cloudflare R2, any S3-compatible store) or one Azure Blob container.
# With a cloud store each member keeps its own local cache under its store dir. The launchers call
# oak_blob_default_local, so a cluster started without OAK_BLOB_BACKEND uses <runtime root>/blobs.
# The launcher writes these into the validator's configuration (src/validator-config.mjs): the store by
# name, credentials only as $[env:…] references the validator resolves from the environment it inherits.
# Nothing here becomes a -D flag: access keys and connection strings must never show up in `ps`, a file,
# the launch record or a log. Export them in your own shell (or in the workspace .env.local, which is
# gitignored).
#
#   OAK_BLOB_BACKEND                  file | aws | azure (launchers default to file)
#   file (validators on one host)
#     OAK_BLOB_FILE_PATH              absolute directory (launchers default to <runtime root>/blobs)
#   aws (AWS S3, Cloudflare R2, S3-compatible)
#     OAK_BLOB_AWS_BUCKET             required
#     OAK_BLOB_AWS_REGION             default us-east-1 (R2: auto)
#     OAK_BLOB_AWS_ENDPOINT           optional (R2: https://<account-id>.r2.cloudflarestorage.com)
#     OAK_BLOB_AWS_ACCESS_KEY_ID      optional pair, both or neither; without them the AWS SDK chain
#     OAK_BLOB_AWS_SECRET_ACCESS_KEY  (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN / AWS_PROFILE)
#   azure
#     OAK_BLOB_AZURE_CONNECTION_STRING  required (secret)
#     OAK_BLOB_AZURE_CONTAINER          required
#
# Clusters that run side by side need their own bucket/container: the cluster config packs map
# per-cluster overrides (CLUSTER_<X>_BLOB_*, FED_3X2_<X>_BLOB_*) onto OAK_BLOB_AWS_BUCKET and
# OAK_BLOB_AZURE_CONTAINER, and the multi-cluster wrappers refuse two clusters on one store
# (oak_blob_require_distinct). Messages name variables, never the value of a secret.

OAK_BLOB_DEFAULT_AWS_REGION="us-east-1"

oak_blob_say() { echo "$*" >&2; }

# oak_blob_default_local ROOT: without a configured store, use the file store ROOT/blobs, shared by
# the validators of this cluster on this host. Exported so the validators inherit it. An aws or
# azure store is left as configured.
oak_blob_default_local() {
  case "${OAK_BLOB_BACKEND:-}" in
    "") export OAK_BLOB_BACKEND=file ;;
    file) ;;
    *) return 0 ;;
  esac
  [ -n "${OAK_BLOB_FILE_PATH:-}" ] || export OAK_BLOB_FILE_PATH="${1%/}/blobs"
}

# oak_blob_require: 0 when the environment satisfies the runtime contract; otherwise name every
# missing or invalid variable on stderr and return 1.
oak_blob_require() {
  local backend="${OAK_BLOB_BACKEND:-}" missing=""
  case "$backend" in
    file)
      case "${OAK_BLOB_FILE_PATH:-}" in
        "") missing="$missing OAK_BLOB_FILE_PATH" ;;
        /*) ;;
        *)
          oak_blob_say "❌ OAK_BLOB_FILE_PATH must be an absolute path shared by every validator of the cluster."
          return 1
          ;;
      esac
      ;;
    aws)
      [ -n "${OAK_BLOB_AWS_BUCKET:-}" ] || missing="$missing OAK_BLOB_AWS_BUCKET"
      if [ -n "${OAK_BLOB_AWS_ACCESS_KEY_ID:-}" ] && [ -z "${OAK_BLOB_AWS_SECRET_ACCESS_KEY:-}" ]; then
        missing="$missing OAK_BLOB_AWS_SECRET_ACCESS_KEY"
      elif [ -z "${OAK_BLOB_AWS_ACCESS_KEY_ID:-}" ] && [ -n "${OAK_BLOB_AWS_SECRET_ACCESS_KEY:-}" ]; then
        missing="$missing OAK_BLOB_AWS_ACCESS_KEY_ID"
      fi
      case "${OAK_BLOB_AWS_ENDPOINT:-}" in
        "" | http://* | https://*) ;;
        *)
          oak_blob_say "❌ OAK_BLOB_AWS_ENDPOINT must be an http(s) URL (R2: https://<account-id>.r2.cloudflarestorage.com)."
          return 1
          ;;
      esac
      ;;
    azure)
      [ -n "${OAK_BLOB_AZURE_CONNECTION_STRING:-}" ] || missing="$missing OAK_BLOB_AZURE_CONNECTION_STRING"
      [ -n "${OAK_BLOB_AZURE_CONTAINER:-}" ] || missing="$missing OAK_BLOB_AZURE_CONTAINER"
      ;;
    "")
      missing=" OAK_BLOB_BACKEND"
      ;;
    *)
      oak_blob_say "❌ OAK_BLOB_BACKEND must be file, aws or azure, not '$backend'."
      return 1
      ;;
  esac
  [ -z "$missing" ] && return 0
  oak_blob_say "❌ Validator blob storage is not configured. Missing:$missing"
  case "$missing" in
    *ACCESS_KEY*) oak_blob_say "   OAK_BLOB_AWS_ACCESS_KEY_ID and OAK_BLOB_AWS_SECRET_ACCESS_KEY go together: set both, or neither for the AWS SDK chain." ;;
  esac
  oak_blob_say "   Export them in your shell (secrets as environment variables only, never as -D flags)."
  oak_blob_say "   Profiles (file, AWS S3, Cloudflare R2, Azure Blob): modes/mock/validators/README.md, \"Blob storage\"."
  return 1
}

# oak_blob_describe: one line naming the store, without any secret.
oak_blob_describe() {
  case "${OAK_BLOB_BACKEND:-}" in
    file)
      echo "file path=${OAK_BLOB_FILE_PATH:-} (shared by the validators on this host)"
      ;;
    aws)
      local creds="AWS SDK default chain"
      [ -n "${OAK_BLOB_AWS_ACCESS_KEY_ID:-}" ] && creds="OAK_BLOB_AWS_ACCESS_KEY_ID/OAK_BLOB_AWS_SECRET_ACCESS_KEY"
      echo "aws bucket=${OAK_BLOB_AWS_BUCKET:-} region=${OAK_BLOB_AWS_REGION:-$OAK_BLOB_DEFAULT_AWS_REGION} endpoint=${OAK_BLOB_AWS_ENDPOINT:-AWS S3} credentials=$creds"
      ;;
    azure)
      echo "azure container=${OAK_BLOB_AZURE_CONTAINER:-} (connection string from OAK_BLOB_AZURE_CONNECTION_STRING)"
      ;;
    *)
      echo "unset"
      ;;
  esac
}

# oak_blob_record_pairs: the non-secret KEY=VALUE pairs that identify the store, for the launch
# record (lib/launch-record.sh). Only the keys of the chosen backend; the region as the runtime
# resolves it.
oak_blob_record_pairs() {
  echo "OAK_BLOB_BACKEND=${OAK_BLOB_BACKEND:-}"
  case "${OAK_BLOB_BACKEND:-}" in
    file)
      echo "OAK_BLOB_FILE_PATH=${OAK_BLOB_FILE_PATH:-}"
      ;;
    aws)
      echo "OAK_BLOB_AWS_BUCKET=${OAK_BLOB_AWS_BUCKET:-}"
      echo "OAK_BLOB_AWS_REGION=${OAK_BLOB_AWS_REGION:-$OAK_BLOB_DEFAULT_AWS_REGION}"
      echo "OAK_BLOB_AWS_ENDPOINT=${OAK_BLOB_AWS_ENDPOINT:-}"
      ;;
    azure)
      echo "OAK_BLOB_AZURE_CONTAINER=${OAK_BLOB_AZURE_CONTAINER:-}"
      ;;
  esac
}

# oak_blob_identity: a comparison key for "the same store" (never printed): the directory for file,
# the endpoint and bucket for aws, the storage account and container for azure. A connection string
# whose account cannot be read compares equal to any other, so a doubtful pair is refused rather
# than shared.
oak_blob_identity() {
  local endpoint account
  case "${OAK_BLOB_BACKEND:-}" in
    file)
      echo "file|${OAK_BLOB_FILE_PATH%/}"
      ;;
    aws)
      endpoint="$(printf '%s' "${OAK_BLOB_AWS_ENDPOINT:-s3}" | tr 'A-Z' 'a-z')"
      echo "aws|${endpoint%/}|${OAK_BLOB_AWS_BUCKET:-}"
      ;;
    azure)
      account="$(printf '%s' "${OAK_BLOB_AZURE_CONNECTION_STRING:-}" | tr ';' '\n' \
        | sed -n -e 's/^[[:space:]]*AccountName=//p' -e 's/^[[:space:]]*BlobEndpoint=//p' | head -n 1 | tr 'A-Z' 'a-z')"
      echo "azure|${account:-?}|${OAK_BLOB_AZURE_CONTAINER:-}"
      ;;
    *)
      echo "unset"
      ;;
  esac
}

# oak_blob_store_name: the bucket or container, for messages.
oak_blob_store_name() {
  case "${OAK_BLOB_BACKEND:-}" in
    file) echo "directory ${OAK_BLOB_FILE_PATH:-}" ;;
    aws) echo "bucket ${OAK_BLOB_AWS_BUCKET:-}" ;;
    azure) echo "container ${OAK_BLOB_AZURE_CONTAINER:-}" ;;
    *) echo "no store" ;;
  esac
}

# oak_blob_require_distinct LABEL IDENTITY NAME [LABEL IDENTITY NAME]...: refuse when two clusters
# resolve to one store (IDENTITY from oak_blob_identity, NAME from oak_blob_store_name). Members of
# one cluster share a bucket; separate clusters never do (one cluster's binary GC could delete the
# other's blobs).
oak_blob_require_distinct() {
  local -a labels=() ids=() names=()
  local i j
  while [ "$#" -ge 3 ]; do
    labels+=("$1"); ids+=("$2"); names+=("$3")
    shift 3
  done
  i=0
  while [ "$i" -lt "${#ids[@]}" ]; do
    j=$((i + 1))
    while [ "$j" -lt "${#ids[@]}" ]; do
      if [ "${ids[$i]}" = "${ids[$j]}" ]; then
        oak_blob_say "❌ ${labels[$i]} and ${labels[$j]} resolve to the same blob store (${names[$i]})."
        case "${ids[$i]}" in
          file\|*)
            oak_blob_say "   Clusters that run side by side need their own directory: unset OAK_BLOB_FILE_PATH so"
            oak_blob_say "   each cluster uses <its runtime root>/blobs."
            ;;
          *)
            oak_blob_say "   Clusters that run side by side need their own bucket/container: set the per-cluster"
            oak_blob_say "   override of one of them (see its config pack and modes/mock/validators/README.md)."
            ;;
        esac
        return 1
      fi
      j=$((j + 1))
    done
    i=$((i + 1))
  done
  return 0
}

# oak_blob_refuse_secret_java_opts OPTS: refuse JVM options that would put a secret on the command
# line (and, through EXTRA_JAVA_OPTS, into the launch record). Names the option, never its value.
oak_blob_refuse_secret_java_opts() {
  local token name
  for token in $1; do
    case "$token" in -D*=*) ;; *) continue ;; esac
    name="${token%%=*}"
    case "$(printf '%s' "$name" | tr 'A-Z' 'a-z')" in
      *secret* | *accesskey* | *access.key* | *access_key* | *connectionstring* | *connection.string* | *connection_string* | *password* | *sessiontoken* | *session.token* | *session_token*)
        oak_blob_say "❌ Refusing JVM option ${name}=…: secrets are read from the environment only (visible in ps otherwise)."
        oak_blob_say "   Export the matching OAK_BLOB_* / AWS_* variable instead and drop the -D option."
        return 1
        ;;
    esac
  done
  return 0
}
