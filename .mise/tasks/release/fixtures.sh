#!/usr/bin/env bash
#MISE description="Upload the stored fixtures that the fixtures release does not hold yet"
#MISE depends=[]
set -euo pipefail
exec node tools/fixtures/publish.ts "$@"
