#!/usr/bin/env bash
set -u
# shellcheck source=../../lifecycle/lib/validator-auth.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../lifecycle/lib/validator-auth.sh"
oak_auth_load

BASES=("http://localhost:8090" "http://localhost:8092" "http://localhost:8094")
# Validator API step B: /health carries latestHead (was /v1/head); /v1/ops/snapshots/health replaces /health/cluster,
# runtime + storage replace /health/deep; /v1/consensus/status replaces /v1/aeron/raft-metrics; cluster-state carries
# role and leadershipHistory (were node-status, leadership-history); /v1/ops/snapshots/replication replaces
# replication-lag; queue/stats pendingCount replaces /v1/proposals/pending/count. /v1/wallets/stats has no replacement.
PATHS=(
  "/health"
  "/v1/ops/snapshots/health"
  "/v1/consensus/status"
  "/v1/proposals/queue/stats"
  "/v1/peers"
  "/v1/blockchain/config"
  "/v1/aeron/cluster-state"
  "/v1/ops/snapshots/replication"
  "/v1/events/recent"
  "/v1/events/stats"
  "/v1/ops/snapshots/runtime"
  "/metrics"
  "/manifest"
  "/journal.log"
  "/api/explore?path=/"
  "/v1/ops/snapshots/storage"
  "/v1/wallets/content?wallet=0x0000000000000000000000000000000000000000"
)

echo "Oak Segment Consensus API smoke check"
for base in "${BASES[@]}"; do
  echo "\n== ${base} =="
  for path in "${PATHS[@]}"; do
    url="${base}${path}"
    : > /tmp/oak_api_body.txt
    status=$(oak_vcurl -s -o /tmp/oak_api_body.txt -w "%{http_code}" "$url" || true)
    body=$(head -c 120 /tmp/oak_api_body.txt | tr '\n' ' ')
    printf "%3s %-45s %s\n" "$status" "$path" "$body"
  done

done

POSTS=(
  "/v1/propose-write"
  "/v1/propose-delete"
  "/v1/register-client"
)

echo "\nPOST endpoint sanity (expect 400/415/503 depending on validation)"
for base in "${BASES[@]}"; do
  echo "\n== ${base} =="
  for path in "${POSTS[@]}"; do
    url="${base}${path}"
    : > /tmp/oak_api_body.txt
    status=$(oak_vcurl -s -o /tmp/oak_api_body.txt -w "%{http_code}" -X POST "$url" || true)
    body=$(head -c 120 /tmp/oak_api_body.txt | tr '\n' ' ')
    printf "%3s %-45s %s\n" "$status" "$path" "$body"
  done
  dummy="${base}/v1/proposals/does-not-exist/status"
  : > /tmp/oak_api_body.txt
  status=$(oak_vcurl -s -o /tmp/oak_api_body.txt -w "%{http_code}" "$dummy" || true)
  body=$(head -c 120 /tmp/oak_api_body.txt | tr '\n' ' ')
  printf "%3s %-45s %s\n" "$status" "/v1/proposals/{id}/status" "$body"

done
