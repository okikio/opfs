#!/usr/bin/env bash
#MISE description="Build crates/wasm and write src/native/opfs.wasm"
#MISE depends=[]
set -euo pipefail
exec node tools/native/build.ts wasm "$@"
