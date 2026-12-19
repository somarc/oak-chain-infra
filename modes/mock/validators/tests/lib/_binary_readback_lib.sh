#!/usr/bin/env bash

# Binary upload checks shared by integration/test-binary-upload.sh (mock) and
# ../../../sepolia/validators/tests/test-binary-upload.sh (sourced; bash 3.2; defining them has
# no side effects). Binaries are uploaded only as the validator-hosted payload of the write
# proposal; the validator stores them in its blob store (shared directory, AWS S3, Cloudflare R2
# or Azure Blob) and hands them back through GET /v1/binary/download-url/{blobId}.
#
# Every function prints its findings and returns 1 on failure; the caller decides to exit.
# The caller's color variables (RED, GREEN, YELLOW, CYAN, NC) are used when set.

# shellcheck source=../../lifecycle/lib/validator-auth.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../lifecycle/lib/validator-auth.sh"
oak_auth_load

binary_ok() { echo -e "${GREEN:-}✅ $*${NC:-}"; }
binary_info() { echo -e "${CYAN:-}   $*${NC:-}"; }
binary_warn() { echo -e "${YELLOW:-}⚠️  $*${NC:-}"; }
binary_err() { echo -e "${RED:-}❌ $*${NC:-}"; }

binary_sha256() {
    if command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | awk '{print $1}'
    else
        sha256sum "$1" | awk '{print $1}'
    fi
}

binary_uri_encode() {
    printf '%s' "$1" | jq -sRr @uri
}

# binary_check_blob_store HEALTH_JSON: the validator reports an active blob store (file, aws, azure).
# Sets BINARY_BLOB_STORE_TYPE.
binary_check_blob_store() {
    local health="$1" active
    active="$(printf '%s' "$health" | jq -r '.blobStoreActive // false' 2>/dev/null || echo false)"
    BINARY_BLOB_STORE_TYPE="$(printf '%s' "$health" | jq -r '.blobStoreType // "unknown"' 2>/dev/null || echo unknown)"
    case "$BINARY_BLOB_STORE_TYPE" in
        file | aws | azure) ;;
        *)
            binary_err "Validator reports blob store type '${BINARY_BLOB_STORE_TYPE}', expected file, aws or azure"
            binary_info "Start the cluster through lifecycle/start-cluster.sh (validators/README.md, \"Blob storage\")."
            return 1
            ;;
    esac
    if [ "$active" != "true" ]; then
        binary_err "Blob store (${BINARY_BLOB_STORE_TYPE}) is not reported active"
        return 1
    fi
    binary_ok "Blob store active (${BINARY_BLOB_STORE_TYPE})"
}

# binary_check_oak_node VALIDATOR_URL STORAGE_PATH: the committed record (genesis 2.4.0) keeps its
# bytes in its `file` child (nt:file), whose jcr:content holds jcr:data as an Oak binary that names
# its blob id ("[Binary: <n> bytes, id=<blob id>]"); the record itself holds no jcr:data.
# Sets BINARY_BLOB_ID.
binary_check_oak_node() {
    local url="$1" storage_path="$2" record content descriptor mime
    BINARY_BLOB_ID=""
    if [ -z "$storage_path" ]; then
        binary_err "Missing storagePath in proposal response"
        return 1
    fi
    record="$(oak_vcurl -s --max-time 60 "$url/api/explore?path=$(binary_uri_encode "$storage_path")")"
    if ! printf '%s' "$record" | jq -e '.properties.contentType' >/dev/null 2>&1; then
        binary_err "Record not found in Oak: $storage_path"
        binary_info "Response: $record"
        return 1
    fi
    binary_ok "Record exists in Oak"
    binary_info "Path: $storage_path"
    if ! printf '%s' "$record" | jq -e '(.children // []) | index("file") != null' >/dev/null 2>&1; then
        binary_err "Record has no file child (nt:file) holding its bytes"
        return 1
    fi
    if printf '%s' "$record" | jq -e '.properties | has("jcr:data")' >/dev/null 2>&1; then
        binary_err "Record holds jcr:data itself; genesis 2.4.0 keeps the bytes in file/jcr:content"
        return 1
    fi
    content="$(oak_vcurl -s --max-time 60 "$url/api/explore?path=$(binary_uri_encode "$storage_path/file/jcr:content")")"
    descriptor="$(printf '%s' "$content" | jq -r '.properties."jcr:data" // empty' 2>/dev/null || true)"
    mime="$(printf '%s' "$content" | jq -r '.properties."jcr:mimeType" // empty' 2>/dev/null || true)"
    case "$descriptor" in
        "[Binary:"*) binary_ok "file/jcr:content/jcr:data stored as Oak binary"; binary_info "$descriptor" ;;
        *) binary_err "file/jcr:content/jcr:data is not stored as a binary: ${descriptor:-$content}"; return 1 ;;
    esac
    case "$descriptor" in
        *", id="*"]") BINARY_BLOB_ID="${descriptor##*, id=}"; BINARY_BLOB_ID="${BINARY_BLOB_ID%]}" ;;
    esac
    if [ -z "$BINARY_BLOB_ID" ]; then
        binary_err "file/jcr:content/jcr:data names no blob id"
        return 1
    fi
    binary_ok "Found the blob id"
    binary_info "Blob ID: $BINARY_BLOB_ID"
    [ -z "$mime" ] || binary_info "jcr:mimeType: $mime"
}

# binary_read_back VALIDATOR_URL BLOB_ID ORIGINAL_FILE: fetch the bytes through a signed URL from
# GET /v1/binary/download-url/{blobId} and compare their sha256 with the uploaded file.
# A validator without URL signing keys answers 503 blob_url_signing_not_configured; then the bytes
# are read from the validator's /api/blob/{blobId} instead, unless REQUIRE_SIGNED_URL=true.
binary_read_back() {
    local url="$1" blob_id="$2" original="$3" out code body signed target id expected actual
    out="$(mktemp "${TMPDIR:-/tmp}/oak-binary-readback.XXXXXX")"
    expected="$(binary_sha256 "$original")"
    signed=""
    # The blob id is "<sha-256>#<length>"; try it as recorded, then without the length.
    for id in "$blob_id" "${blob_id%%#*}"; do
        body="$(oak_vcurl -s --max-time 60 -w '\n%{http_code}' "$url/v1/binary/download-url/$(binary_uri_encode "$id")?ttl=300")"
        code="$(printf '%s' "$body" | tail -n 1)"
        body="$(printf '%s' "$body" | sed '$d')"
        if [ "$code" = "200" ]; then
            signed="$(printf '%s' "$body" | jq -r '.url // empty' 2>/dev/null || true)"
            [ -n "$signed" ] && break
        fi
        if [ "$code" = "503" ] && printf '%s' "$body" | grep -q 'blob_url_signing_not_configured'; then
            break
        fi
        [ "$id" = "${blob_id%%#*}" ] && break
    done
    if [ -n "$signed" ]; then
        case "$signed" in
            http://* | https://*) target="$signed" ;;
            *) target="$url$signed" ;;
        esac
        binary_ok "Signed download URL issued (/v1/binary/download-url)"
    elif [ "$code" = "503" ] && [ "${REQUIRE_SIGNED_URL:-false}" != "true" ]; then
        binary_warn "Validator issues no signed URLs: $(printf '%s' "$body" | jq -r '.message // .error // empty' 2>/dev/null)"
        binary_warn "Reading the bytes from /api/blob instead (REQUIRE_SIGNED_URL=true makes this a failure)."
        target="$url/api/blob/$(binary_uri_encode "${blob_id%%#*}")"
    else
        binary_err "Binary read-back: /v1/binary/download-url answered HTTP $code"
        binary_info "Response: $body"
        rm -f "$out"
        return 1
    fi
    code="$(oak_vcurl -s --max-time 120 -o "$out" -w '%{http_code}' "$target" || echo 000)"
    if [ "$code" != "200" ]; then
        binary_err "Binary read-back: download answered HTTP $code"
        rm -f "$out"
        return 1
    fi
    actual="$(binary_sha256 "$out")"
    rm -f "$out"
    if [ "$actual" != "$expected" ]; then
        binary_err "Binary read-back: sha256 differs from the uploaded file"
        binary_info "uploaded: $expected"
        binary_info "read:     $actual"
        return 1
    fi
    binary_ok "Read-back bytes match the upload (sha256 $expected)"
}
