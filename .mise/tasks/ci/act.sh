#!/usr/bin/env bash
#MISE description="Run a GitHub Actions workflow locally with act"
#MISE depends=[]
# Example: mise run ci:act .github/workflows/ci.yml --event workflow_dispatch
# act needs a running Docker daemon. act is a lazy tool in mise.toml, installed on first use.
set -euo pipefail
exec node tools/ci/act.ts "$@"
