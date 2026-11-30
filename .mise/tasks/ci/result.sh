#!/usr/bin/env bash
#MISE description="Fail unless every selected CI lane succeeded"
#MISE depends=[]
set -euo pipefail
exec node tools/ci/result.ts "$@"
