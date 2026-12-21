#!/usr/bin/env bash
#MISE description="Benchmark known-size multipart writes against disposable Silo"
#MISE depends=["prepare:deps", "check:wasm"]
set -euo pipefail
exec node harness/silo-run.ts --benchmark
