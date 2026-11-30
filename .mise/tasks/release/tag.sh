#!/usr/bin/env bash
#MISE description="Tag the published revision and create its GitHub release"
#MISE depends=[]
set -euo pipefail
exec node tools/release/tag.ts "$@"
