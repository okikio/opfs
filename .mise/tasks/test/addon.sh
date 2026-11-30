#!/usr/bin/env bash
#MISE description="Install the packed addon and loader into an empty consumer and load them on Node.js, Bun and Deno"
#MISE depends=[]
set -euo pipefail
exec node tools/native/packages.ts verify "$@"
