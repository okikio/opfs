#!/usr/bin/env bash
#MISE description="Lint the documentation of every deno.json export entry"
#MISE depends=["prepare:deps"]
set -euo pipefail
exec node tools/check/docs.ts
