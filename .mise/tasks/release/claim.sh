#!/usr/bin/env bash
#MISE description="Claim package names with Fledgling: --target npm|jsr, then --yes to apply"
#MISE depends=["prepare:deps"]
set -euo pipefail
exec node tools/release/claim.ts "$@"
