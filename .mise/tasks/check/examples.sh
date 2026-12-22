#!/usr/bin/env bash
#MISE description="Type-check the Markdown examples registered in tools/check/examples.ts"
#MISE depends=["prepare:deps"]
set -euo pipefail
exec node tools/check/examples.ts --check
