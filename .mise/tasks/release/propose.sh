#!/usr/bin/env bash
#MISE description="Commit the generated version on release/versions and open its pull request"
#MISE depends=[]
set -euo pipefail
exec node tools/release/propose.ts "$@"
