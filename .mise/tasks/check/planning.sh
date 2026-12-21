#!/usr/bin/env bash
#MISE description="Check the storage expansion planning records"
set -euo pipefail
node planning/storage/research/validate.ts
exec node tools/catalog/queue.ts --check
