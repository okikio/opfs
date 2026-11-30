#!/usr/bin/env bash
#MISE description="Build the Node-API addon and the C ABI library into .tmp/native"
#MISE depends=[]
set -euo pipefail
exec node tools/native/build.ts native "$@"
