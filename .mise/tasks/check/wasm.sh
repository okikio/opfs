#!/usr/bin/env bash
#MISE description="Check that src/native/opfs.wasm matches the crates/wasm build"
#MISE depends=[]
set -euo pipefail
exec node tools/native/build.ts wasm --check
