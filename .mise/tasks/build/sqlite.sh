#!/usr/bin/env bash
#MISE description="Build SQLite as a Wasm module, embedded text and plain JavaScript"
#MISE depends=[]
set -euo pipefail
exec node tools/native/sqlite.ts build "$@"
