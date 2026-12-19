#!/bin/bash
# Binary upload gate (Sepolia) - Do It Live! 🎉
#
# Uploads a binary (do-it-live.jpeg) as the validator-hosted payload of a paid write proposal
# (multipart), waits for the commit, checks the Oak record (its file/jcr:content holds jcr:data as a
# binary naming its blob id), and reads the bytes back through GET /v1/binary/download-url/{blobId}
# (signed URL), comparing sha256.
# The validator keeps binaries in its blob store (shared directory, AWS S3, Cloudflare R2 or Azure Blob); this
# test needs no blob credentials of its own. Without URL signing keys on the validator the bytes are
# read from /api/blob instead, unless REQUIRE_SIGNED_URL=true. Checks shared with the mock test:
# ../../../mock/validators/tests/lib/_binary_readback_lib.sh
#
# Chain-backed mode: the write must carry a REAL settlement. Nothing here is invented.
#   PROPOSAL_ID           the 0x+64-hex id you passed to ValidatorPaymentV5.payWrite(proposalId, flags)
#   TX_HASH               the confirmed payWrite transaction hash (0x+64 hex)
#   OAK_TEST_PRIVATE_KEY  0x-hex private key of the wallet that sent payWrite; it signs the write
#                         (personal_sign over exactly the message) and becomes walletAddress.
#                         It reaches `oak-chain tx write` through --key-env (environment, not
#                         argv), so it never appears in process listings; still, use a dedicated test key.
# TEST_WALLET, if set, must equal the key's address (the payment proof's `from`).
# The transaction is built by the shared builder `oak-chain tx` (OAK_CHAIN_CLI overrides its path).

set -e

# shellcheck source=../../../mock/validators/lifecycle/lib/validator-auth.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../../mock/validators/lifecycle/lib/validator-auth.sh"
oak_auth_load

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SCRIPT_DIR/config.sh" ]; then
    # Optional local overrides for validator URL, wallets, and fixture paths.
    source "$SCRIPT_DIR/config.sh"
fi
# shellcheck source=../../../mock/validators/tests/lib/_binary_readback_lib.sh
source "$SCRIPT_DIR/../../../mock/validators/tests/lib/_binary_readback_lib.sh"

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
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
DEFAULT_BINARY_FILE="${REPO_ROOT}/fixtures/binaries/do-it-live.jpeg"
BINARY_FILE="${1:-$DEFAULT_BINARY_FILE}"
TEST_WALLET="${TEST_WALLET:-}"
PROPOSAL_ID="${PROPOSAL_ID:-}"
TX_HASH="${TX_HASH:-}"
OAK_TEST_PRIVATE_KEY="${OAK_TEST_PRIVATE_KEY:-}"
OAK_CHAIN_CLI="${OAK_CHAIN_CLI:-${REPO_ROOT}/bin/oak-chain.mjs}"
WRITE_WAIT_SECONDS="${WRITE_WAIT_SECONDS:-90}"
REQUIRE_SIGNED_URL="${REQUIRE_SIGNED_URL:-false}"
OPERATION_ID=""
STORAGE_PATH=""

# Chain-backed preconditions: a real payWrite settlement and the payer's signing key, from env.
require_settlement() {
    local missing=""
    [ -n "$PROPOSAL_ID" ] || missing="${missing} PROPOSAL_ID"
    [ -n "$TX_HASH" ] || missing="${missing} TX_HASH"
    [ -n "$OAK_TEST_PRIVATE_KEY" ] || missing="${missing} OAK_TEST_PRIVATE_KEY"
    if [ -n "$missing" ]; then
        echo -e "${RED}❌ Missing:${missing}${NC}"
        echo -e "${YELLOW}   Sepolia writes need a real settlement: call ValidatorPaymentV5.payWrite(proposalId, flags)${NC}"
        echo -e "${YELLOW}   from the signing wallet, then export PROPOSAL_ID (the id you paid for), TX_HASH (the${NC}"
        echo -e "${YELLOW}   confirmed payWrite tx hash) and OAK_TEST_PRIVATE_KEY (that wallet's key). None are invented here.${NC}"
        exit 1
    fi
    if ! [[ "$PROPOSAL_ID" =~ ^0x[0-9a-fA-F]{64}$ ]]; then
        echo -e "${RED}❌ PROPOSAL_ID must be 0x + 64 hex (the payWrite proposalId): ${PROPOSAL_ID}${NC}"
        exit 1
    fi
    if ! [[ "$TX_HASH" =~ ^0x[0-9a-fA-F]{64}$ ]]; then
        echo -e "${RED}❌ TX_HASH must be the 0x + 64-hex payWrite transaction hash: ${TX_HASH}${NC}"
        exit 1
    fi
    if [ "$(printf '%s' "$TX_HASH" | tr 'A-F' 'a-f')" = "$(printf '%s' "$PROPOSAL_ID" | tr 'A-F' 'a-f')" ]; then
        echo -e "${RED}❌ TX_HASH equals PROPOSAL_ID; that is the mock settlement, not a Sepolia payWrite hash${NC}"
        exit 1
    fi
    if ! command -v node > /dev/null 2>&1 || [ ! -f "$OAK_CHAIN_CLI" ]; then
        echo -e "${RED}❌ Need node and the oak-chain CLI at ${OAK_CHAIN_CLI} (set OAK_CHAIN_CLI)${NC}"
        exit 1
    fi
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
    binary_check_blob_store "$HEALTH_JSON" || exit 1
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
    # Conformant chain-backed write: the paid proposalId, ethereumTxHash = the payWrite tx hash,
    # and a personal_sign by the paying wallet over exactly the message. No paymentTier.
    local tx_json
    if ! tx_json=$(OAK_TEST_PRIVATE_KEY="$OAK_TEST_PRIVATE_KEY" node "$OAK_CHAIN_CLI" tx write --key-env OAK_TEST_PRIVATE_KEY \
        --proposal-id "$PROPOSAL_ID" --tx-hash "$TX_HASH" --content-type file \
        --message "[BINARY TEST] Binary upload: $(basename "$BINARY_FILE") ($MIME_TYPE)" --format json); then
        echo -e "${RED}❌ Could not build the signed write (check OAK_TEST_PRIVATE_KEY)${NC}"
        exit 1
    fi
    local signer
    signer=$(printf '%s' "$tx_json" | jq -r '.walletAddress')
    if [ -n "$TEST_WALLET" ] && [ "$(printf '%s' "$TEST_WALLET" | tr 'A-F' 'a-f')" != "$signer" ]; then
        echo -e "${RED}❌ TEST_WALLET ${TEST_WALLET} is not the address of OAK_TEST_PRIVATE_KEY (${signer})${NC}"
        exit 1
    fi
    TEST_WALLET="$signer"
    # Multipart: every signed field as a literal --form-string (unlike -F, it does not interpret
    # ; @ <), plus the binary.
    local form_args=()
    local field
    while IFS= read -r -d '' field; do
        form_args+=(--form-string "$field")
    done < <(printf '%s' "$tx_json" | jq -j 'to_entries[] | "\(.key)=\(.value)\u0000"')

    echo -e "${YELLOW}   Submitting to validator (multipart form data)...${NC}"

    RESPONSE=$(oak_vcurl -s -w "\n%{http_code}" -X POST "$VALIDATOR_URL/v1/propose-write" \
        -H "Expect:" \
        "${form_args[@]}" \
        -F "file=@${BINARY_FILE};type=${MIME_TYPE}")
    
    HTTP_CODE=$(echo "$RESPONSE" | tail -n1)
    RESPONSE_BODY=$(echo "$RESPONSE" | sed '$d')
    
    if [ "$HTTP_CODE" = "200" ] || [ "$HTTP_CODE" = "202" ]; then
        OPERATION_ID=$(echo "$RESPONSE_BODY" | jq -r '.operationId // .proposalId // empty' 2>/dev/null || true)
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
    echo -e "${PURPLE}🚀 Binary Upload Test (Sepolia) - DO IT LIVE! 🎉${NC}"
    echo -e "${PURPLE}━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${NC}"
    echo ""
    
    require_settlement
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
