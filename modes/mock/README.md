# Mock Mode

Mock mode is local-only and focused on validator lifecycle operations. The chain is simulated;
binaries go to a directory the cluster's validators share on this host, or to a cloud bucket (AWS S3,
Cloudflare R2 or Azure Blob) configured from your shell (see `validators/README.md`, "Blob storage").

## Included

- `validators/`
  - local startup/teardown scripts
  - additive 3x2 dual-cluster sharding wrappers
  - explicit config packs for shared 3x2 defaults plus per-cluster overrides
  - troubleshooting notes for local Aeron collisions and sharding bring-up
  - validator debug helpers
  - monitoring utilities
  - validation/test scripts
  - mock env configuration (blob storage settings come from your shell)
- `load-tests/`
  - smoke/light/medium/heavy/soak load profiles
  - queue samplers and metrics monitors

## Excluded by Design

- Sling starter orchestration
- EDS site startup/stopping scripts
- SDK build/setup pipelines
