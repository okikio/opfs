#!/usr/bin/env bash
#MISE description="Verify ranged reads and multipart writes against disposable Silo"
#MISE depends=["prepare:deps", "build:native", "check:wasm"]
set -euo pipefail
exec node harness/silo-run.ts "$@"
