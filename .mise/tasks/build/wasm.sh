#!/usr/bin/env bash
#MISE description="Build raw and embedded scalar and SIMD Wasm"
#MISE depends=["prepare:deps"]
set -euo pipefail
exec node tools/native/build.ts wasm "$@"
