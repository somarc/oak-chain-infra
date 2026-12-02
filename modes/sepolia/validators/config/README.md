# Sepolia Config

Environment templates used by Sepolia-mode validator lifecycle scripts.

- `sepolia.env`: active local defaults (safe to customize on your machine)
- `sepolia.env.example`: template with required variables and validation checks
- No file here holds blob storage settings: without `OAK_BLOB_BACKEND` the validators share
  `<runtime root>/blobs`; a bucket/container and credentials come from your shell (see
  `../../../mock/validators/README.md`, "Blob storage")

These files are local development seeds and should be copied to local overrides for machine-specific values.
