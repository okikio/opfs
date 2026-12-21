#!/usr/bin/env bash
#MISE description="Run the native test family on one runtime against the built addon and library"
#MISE depends=["build:native", "prepare:deps", "prepare:fixtures"]
set -euo pipefail
exec node tools/test/suite.ts "${1:?Name a runtime: deno, node or bun}" --family native
