#!/usr/bin/env bash
#MISE description="Build the npm package and test it from a clean consumer"
#MISE depends=["prepare:deps", "prepare:fixtures"]
set -euo pipefail
exec deno run --frozen --config deno.jsonc -A tools/npm/pack.ts --verify
