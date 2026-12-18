#!/usr/bin/env bash
#MISE description="Check that package.json, deno.jsonc and Sampo agree on versions"
#MISE depends=["prepare:deps"]
set -euo pipefail
exec node tools/releases/versions.ts
