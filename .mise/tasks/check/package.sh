#!/usr/bin/env bash
#MISE description="Build the npm package and test it from a clean consumer"
#MISE depends=["prepare:deps"]
set -euo pipefail
exec deno run --config deno.json --frozen -A tools/npm/pack.ts --verify
