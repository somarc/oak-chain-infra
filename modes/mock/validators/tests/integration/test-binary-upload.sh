#!/bin/bash
# Binary upload gate - Do It Live! 🎉
#
# Uploads a binary (do-it-live.jpeg) as the validator-hosted payload of a standard write proposal
# (multipart), waits for the commit, checks the Oak record (its file/jcr:content holds jcr:data as a
# binary naming its blob id), and reads the bytes back through GET /v1/binary/download-url/{blobId}
# (signed URL), comparing sha256.
# The validator keeps binaries in its blob store (shared directory, AWS S3, Cloudflare R2 or Azure Blob);
# this test needs no blob credentials of its own. A validator without URL signing keys answers the
# download-url request with 503; the bytes are then read from /api/blob instead, unless
# REQUIRE_SIGNED_URL=true.

set -e

# shellcheck source=../../lifecycle/lib/validator-auth.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../lifecycle/lib/validator-auth.sh"
oak_auth_load

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/config.sh" ]; then
    # Optional local overrides for validator URL, wallets, and fixture paths.
    source "$SCRIPT_DIR/config.sh"
fi
# The write is built by the shared conformant builder `oak-chain tx` (modes/mock/lib/oak-tx.sh).
source "$SCRIPT_DIR/../../../lib/oak-tx.sh"
# shellcheck source=../lib/_binary_readback_lib.sh
source "$SCRIPT_DIR/../lib/_binary_readback_lib.sh"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
PURPLE='\033[0;35m'
CYAN='\033[0;36m'
NC='\033[0m' # No Color

# Configuration
VALIDATOR_URL="${VALIDATOR_URL:-http://localhost:8090}"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../../.." && pwd)"
DEFAULT_BINARY_FILE="${REPO_ROOT}/fixtures/binaries/do-it-live.jpeg"
BINARY_FILE="${1:-$DEFAULT_BINARY_FILE}"
TEST_WALLET="${TEST_WALLET:-}"
DEFAULT_TEST_WALLET="0x03c6fced478cbbc9a4fab34ef9f40767739d1ff7"
WRITE_WAIT_SECONDS="${WRITE_WAIT_SECONDS:-90}"
REQUIRE_SIGNED_URL="${REQUIRE_SIGNED_URL:-false}"
OPERATION_ID=""
PROPOSAL_ID=""
STORAGE_PATH=""

# Shard-local test wallet (a key we hold) for the first prefix of "HH" or "HH-HH".
wallet_from_local_prefixes() {
    local prefixes
    prefixes="$(printf '%s' "$1" | tr -d '[:space:]')"
    case "$prefixes" in
        [0-9a-fA-F][0-9a-fA-F] | [0-9a-fA-F][0-9a-fA-F]-[0-9a-fA-F][0-9a-fA-F])
            test_wallet_for_prefix "${prefixes:0:2}"
            ;;
    esac
}

# Check validator status
check_validator() {
    echo ""
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${CYAN}🏛️  Checking Validator Status${NC}"
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    
    if ! oak_vcurl -s -f "$VALIDATOR_URL/health" > /dev/null 2>&1; then
        echo -e "${RED}❌ Validator not responding at $VALIDATOR_URL${NC}"
        echo -e "${YELLOW}   Start with: ./local-dev.sh start validators${NC}"
        exit 1
    fi
    
    echo -e "${GREEN}✅ Validator online${NC}"
    
    HEALTH_JSON=$(oak_vcurl -s "$VALIDATOR_URL/health")
    # Sharding is on the health snapshot (token via oak_vcurl), not on /health.
    LOCAL_PREFIXES=$(oak_vcurl -s "$VALIDATOR_URL/v1/ops/snapshots/health" | jq -r '.data.sharding.localPrefixes // empty' 2>/dev/null || true)

    if [ -z "$TEST_WALLET" ]; then
        if [ -n "$LOCAL_PREFIXES" ] && [ "$LOCAL_PREFIXES" != "none" ]; then
            TEST_WALLET="$(wallet_from_local_prefixes "$LOCAL_PREFIXES")"
        fi
        TEST_WALLET="${TEST_WALLET:-$DEFAULT_TEST_WALLET}"
    fi
    # The write is signed by TEST_WALLET, so it must be a key we hold: any other address selects
    # the held test key with the same first byte (same shard).
    TEST_WALLET="$(test_wallet_for_address "$TEST_WALLET")"

    binary_check_blob_store "$HEALTH_JSON" || exit 1

    echo -e "${CYAN}   Test Wallet: ${TEST_WALLET}${NC}"
}

# Check binary file
check_binary() {
    echo ""
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${CYAN}📦 Checking Binary File${NC}"
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    
    if [ ! -f "$BINARY_FILE" ]; then
        echo -e "${RED}❌ Binary file not found: $BINARY_FILE${NC}"
        echo -e "${YELLOW}   Usage: $0 <path-to-binary-file>${NC}"
        exit 1
    fi
    
    FILE_SIZE=$(stat -f%z "$BINARY_FILE" 2>/dev/null || stat -c%s "$BINARY_FILE" 2>/dev/null)
    FILE_SIZE_KB=$((FILE_SIZE / 1024))
    FILE_TYPE=$(file -b --mime-type "$BINARY_FILE")
    
    echo -e "${GREEN}✅ Binary file found${NC}"
    echo -e "${CYAN}   Path: $BINARY_FILE${NC}"
    echo -e "${CYAN}   Size: ${FILE_SIZE_KB} KB${NC}"
    echo -e "${CYAN}   Type: $FILE_TYPE${NC}"
    
    if [ $FILE_SIZE -lt 16384 ]; then
        echo -e "${YELLOW}   ⚠️  Warning: File < 16KB (may be stored inline in segments, not in the blob store)${NC}"
    else
        echo -e "${GREEN}   ✓ File ≥ 16KB (goes to the blob store)${NC}"
    fi
}

# Create write proposal with binary
submit_proposal() {
    echo ""
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${CYAN}✍️  Submitting Write Proposal with Binary${NC}"
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"

    echo -e "${YELLOW}   Creating proposal...${NC}"

    MIME_TYPE=$(file -b --mime-type "$BINARY_FILE")
    # Conformant write: signed by TEST_WALLET's test key over exactly the message, with
    # ethereumTxHash = proposalId (the mock settlement hash) and no paymentTier.
    local form
    if ! form=$(oak_tx_as "$TEST_WALLET" write --content-type file \
        --message "[BINARY TEST] Binary upload: $(basename "$BINARY_FILE") ($MIME_TYPE)"); then
        echo -e "${RED}❌ Could not build a signed write for wallet $TEST_WALLET${NC}"
        exit 1
    fi
    PROPOSAL_ID="$(oak_tx_form_field "$form" proposalId)"
    TX_HASH="$(oak_tx_form_field "$form" ethereumTxHash)"
    oak_tx_form_to_multipart_args "$form"
    oak_register_wallet "$TEST_WALLET" "$VALIDATOR_URL" || true

    echo -e "${YELLOW}   Submitting to validator (multipart form data)...${NC}"

    RESPONSE=$(oak_vcurl -s -w "\n%{http_code}" -X POST "$VALIDATOR_URL/v1/propose-write" \
        -H "Expect:" \
        "${OAK_TX_MULTIPART_ARGS[@]}" \
        -F "file=@${BINARY_FILE};type=${MIME_TYPE}")
    
    HTTP_CODE=$(echo "$RESPONSE" | tail -n1)
    RESPONSE_BODY=$(echo "$RESPONSE" | sed '$d')
    
    if [ "$HTTP_CODE" = "200" ] || [ "$HTTP_CODE" = "202" ]; then
        OPERATION_ID=$(echo "$RESPONSE_BODY" | jq -r '.operationId // .proposalId // empty' 2>/dev/null || true)
        if [ -z "$OPERATION_ID" ]; then
            OPERATION_ID="$PROPOSAL_ID"
        fi
        STORAGE_PATH=$(echo "$RESPONSE_BODY" | jq -r '.storagePath // empty' 2>/dev/null || true)
        echo -e "${GREEN}✅ Proposal submitted (HTTP $HTTP_CODE)${NC}"
        echo -e "${CYAN}   Proposal ID: $PROPOSAL_ID${NC}"
        echo -e "${CYAN}   TX Hash: $TX_HASH${NC}"
        echo -e "${CYAN}   Wallet: $TEST_WALLET${NC}"
        echo -e "${CYAN}   Binary: $(basename "$BINARY_FILE") (${FILE_SIZE_KB} KB)${NC}"
        if [ -n "$OPERATION_ID" ]; then
            echo -e "${CYAN}   Operation ID: $OPERATION_ID${NC}"
        fi
        if [ -n "$STORAGE_PATH" ]; then
            echo -e "${CYAN}   Storage Path: $STORAGE_PATH${NC}"
        fi
        if [ ! -z "$RESPONSE_BODY" ]; then
            echo -e "${CYAN}   Response: $RESPONSE_BODY${NC}"
        fi
    else
        echo -e "${RED}❌ Proposal failed (HTTP $HTTP_CODE)${NC}"
        echo -e "${RED}   Response: $RESPONSE_BODY${NC}"
        exit 1
    fi
}

# Wait for write to be processed
wait_for_write() {
    echo ""
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${CYAN}⏳ Waiting for Write to be Processed${NC}"
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    
    if [ -z "$OPERATION_ID" ]; then
        echo -e "${RED}❌ Missing operationId in proposal response${NC}"
        exit 1
    fi

    echo -e "${YELLOW}   Polling operation status for up to ${WRITE_WAIT_SECONDS} seconds...${NC}"

    local remaining=$WRITE_WAIT_SECONDS
    while [ "$remaining" -gt 0 ]; do
        OPERATION_RESPONSE=$(oak_vcurl -s "$VALIDATOR_URL/v1/ops/operations/$OPERATION_ID")
        OPERATION_STATE=$(echo "$OPERATION_RESPONSE" | jq -r '.state // empty' 2>/dev/null || true)
        SOURCE_STATE=$(echo "$OPERATION_RESPONSE" | jq -r '.sourceState // "unknown"' 2>/dev/null || echo "unknown")
        DURABILITY_STATE=$(echo "$OPERATION_RESPONSE" | jq -r '.durabilityState // "unknown"' 2>/dev/null || echo "unknown")

        if [ "$OPERATION_STATE" = "COMMITTED" ]; then
            echo -e "${GREEN}✅ Operation committed${NC}"
            echo -e "${CYAN}   Source State: $SOURCE_STATE${NC}"
            echo -e "${CYAN}   Durability State: $DURABILITY_STATE${NC}"
            return
        fi

        if [ "$OPERATION_STATE" = "FAILED" ] || [ "$OPERATION_STATE" = "REJECTED" ] || [ "$OPERATION_STATE" = "TIMED_OUT" ]; then
            echo -e "${RED}❌ Operation ended in state: $OPERATION_STATE${NC}"
            echo -e "${YELLOW}   Response: $OPERATION_RESPONSE${NC}"
            exit 1
        fi

        echo -ne "${CYAN}   ⏱️  ${remaining}s remaining | state=${OPERATION_STATE:-unknown} source=${SOURCE_STATE} durability=${DURABILITY_STATE}\r${NC}"
        sleep 2
        remaining=$((remaining - 2))
    done

    echo ""
    echo -e "${RED}❌ Timed out waiting for operation to commit${NC}"
    echo -e "${YELLOW}   Last response: $OPERATION_RESPONSE${NC}"
    exit 1
}

# Check the committed Oak node
check_oak_node() {
    echo ""
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${CYAN}🌳 Checking Oak Node${NC}"
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    binary_check_oak_node "$VALIDATOR_URL" "$STORAGE_PATH" || exit 1
}

# Read the bytes back through a signed download URL
read_back_binary() {
    echo ""
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${CYAN}📥 Reading the Binary Back (signed download URL)${NC}"
    echo -e "${CYAN}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    binary_read_back "$VALIDATOR_URL" "$BINARY_BLOB_ID" "$BINARY_FILE" || exit 1
}

# Main execution
main() {
    echo -e "${PURPLE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${PURPLE}🚀 Binary Upload Test - DO IT LIVE! 🎉${NC}"
    echo -e "${PURPLE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo ""
    
    check_validator
    check_binary
    submit_proposal
    wait_for_write
    check_oak_node
    read_back_binary
    
    echo ""
    echo -e "${PURPLE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo -e "${GREEN}✅ Binary Upload Test Complete!${NC}"
    echo -e "${PURPLE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo ""
    echo -e "${CYAN}📝 Summary:${NC}"
    echo -e "${CYAN}   Binary File: $BINARY_FILE${NC}"
    echo -e "${CYAN}   Proposal ID: $PROPOSAL_ID${NC}"
    echo -e "${CYAN}   Operation ID: $OPERATION_ID${NC}"
    echo -e "${CYAN}   Oak Node Path: $STORAGE_PATH${NC}"
    echo -e "${CYAN}   Blob ID: $BINARY_BLOB_ID (${BINARY_BLOB_STORE_TYPE} blob store)${NC}"
    echo -e "${CYAN}   Test Wallet: $TEST_WALLET${NC}"
    echo ""
}

# Run main (sourcing the script only defines its functions).
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
    main
fi
