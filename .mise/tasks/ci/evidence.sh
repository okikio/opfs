#!/usr/bin/env bash
#MISE description="Read GitHub Actions run history for the CI baseline or release evidence"
#MISE depends=[]
set -euo pipefail
exec node tools/ci/evidence.ts "$@"
