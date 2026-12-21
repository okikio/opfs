#!/usr/bin/env bash
#MISE description="Verify Rust S3 ranged reads from a disposable Silo bucket"
#MISE depends=["prepare:deps", "build:native", "check:wasm"]
set -euo pipefail
exec node harness/silo-run.ts
