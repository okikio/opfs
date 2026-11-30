#!/usr/bin/env bash
#MISE description="Publish the downloaded addon packages: every platform package, then the loader"
#MISE depends=[]
set -euo pipefail
exec node tools/native/packages.ts publish "$@"
