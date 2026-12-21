#!/usr/bin/env bash
#MISE description="Inspect and exercise execution coverage for the OPFS storage catalog"
set -euo pipefail
exec node tools/catalog/queue.ts "$@"
