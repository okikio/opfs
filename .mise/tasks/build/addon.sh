#!/usr/bin/env bash
#MISE description="Build this host's Node-API addon package and the @okikio/opfs-native loader into .tmp/native/packages"
#MISE depends=[]
set -euo pipefail
exec node tools/native/packages.ts build "$@"
