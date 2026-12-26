#!/usr/bin/env bash
#MISE description="Create the @opfs/* names on npm once, with your own npm login (--dry-run shows them)"
#MISE depends=[]
set -euo pipefail
exec node tools/native/packages.ts reserve "$@"
