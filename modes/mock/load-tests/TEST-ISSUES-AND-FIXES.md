# Load Test Issues & Fixes

## Issue 1: macOS `head -n -1` Incompatibility ✅ FIXED

**Problem**: Script used `head -n -1` to strip HTTP status code from curl output.

```bash
# Linux (works)
response=$(curl -s -w "\n%{http_code}" ...)
body=$(echo "$response" | head -n -1)  # Works on Linux

# macOS (fails)
head: illegal line count -- -1
```

**Fix**: Use `sed '$d'` instead (works on both macOS and Linux)

```bash
body=$(echo "$response" | sed '$d')  # Remove last line - macOS compatible
```

**Status**: ✅ Fixed in `write-binary-delete-gc-test.sh`

---

## Issue 2: Path Sharding Violation ✅ FIXED

**Problem**: Script wrote to `/oak-chain/test-gc-20260116-220406/content-1` (flat path).

**Error**:
```
HTTP 403: Path ownership violation
Only content under /oak-chain/74/2d/35/0x742d35cc6634c0532925a3b844bc9e7595f0beb0/ can be deleted
```

**Root Cause**: Oak-Chain uses **wallet-based path sharding** (ADR 046).

**Correct Path Structure**:
```
/oak-chain/{shard-prefix}/{wallet-lowercase}/content/...

Example:
Wallet: 0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb0
Shard:  74/2d/35 (first 3 bytes of wallet, hex-encoded)
Path:   /oak-chain/74/2d/35/0x742d35cc6634c0532925a3b844bc9e7595f0beb0/content-1
```

**Why This Matters**:
- **Ownership verification**: Only the wallet owner can write/delete content under their shard
- **Deterministic sharding**: `hash(wallet) → shard → validator assignment`
- **Cross-cluster reads**: Composite mounts work because of predictable paths
- **Layer 1 architecture**: Wallet address IS the namespace

**Fix Applied**:
```bash
# Calculate wallet-sharded path
WALLET_LOWER=$(echo "$TEST_WALLET" | tr '[:upper:]' '[:lower:]')
SHARD_PREFIX="${WALLET_LOWER:2:2}/${WALLET_LOWER:4:2}/${WALLET_LOWER:6:2}"
WALLET_ROOT="/oak-chain/${SHARD_PREFIX}/${WALLET_LOWER}"

# Use wallet-sharded path
content_path="${WALLET_ROOT}/test-gc-${TIMESTAMP}/content-${i}"
```

**Status**: ✅ Fixed in `write-binary-delete-gc-test.sh`

---

## Issue 3: Missing content-address property in UI ✅ OBSOLETE

Validators no longer use a content-addressed local daemon for binaries. A binary is uploaded only as the
validator-hosted payload of the write, stored in the cluster's cloud blob store (AWS S3, Cloudflare R2 or
Azure Blob), and its record's `file/jcr:content` holds it as `jcr:data` (genesis 2.4.0); it is read back through
`GET /v1/binary/download-url/{blobId}`. See `../validators/tests/integration/test-binary-upload.sh`.

---

## Issue 4: EDS (port 3000) Not Working 🔍 SEPARATE

**Observation**: Frontend at http://localhost:3000 not working.

**Previous Fix**: Killed stale process on port 3000.

**Current Status**: Unknown - needs separate investigation.

**Check**:
```bash
# Is EDS running?
lsof -ti :3000

# Check EDS logs
tail -f ~/oak-chain/logs/eds.log
```

**Likely Causes**:
1. Process killed, not restarted
2. EDS build issues (`npm install` needed)
3. Config pointing to wrong validator URL

**Fix** (if needed):
```bash
cd OAK/blockchain-aem-eds
npm install
npx serve -p 3000
```

---

## Summary

| Issue | Status | Severity | Fix |
|-------|--------|----------|-----|
| macOS `head -n -1` | ✅ Fixed | High | Use `sed '$d'` |
| Path sharding | ✅ Fixed | Critical | Use wallet-sharded paths |
| Content-address property missing | ✅ Obsolete | — | Binaries live in the cloud blob store (`file/jcr:content/jcr:data`) |
| EDS not working | 🔍 Separate | Low | Restart EDS server |

---

## Run Fixed Test

```bash
cd /Users/mhess/aem/aem-code/OAK/blockchain-aem-infra/scripts/local-development/load-tests
./write-binary-delete-gc-test.sh
```

**Expected Result**:
- ✅ 50 writes (20 with binaries)
- ✅ 10 deletes (20% ratio)
- ✅ No `head: illegal line count` errors
- ✅ No 403 path ownership errors
