#!/usr/bin/env bash
#MISE description="Check that raw and embedded Wasm match both Rust builds"
#MISE depends=["prepare:deps"]
set -euo pipefail
exec node tools/native/build.ts wasm --check "$@"
