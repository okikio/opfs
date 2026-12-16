#!/usr/bin/env bash
#MISE description="Scan Git history for committed secrets"
set -euo pipefail
# Scan all commits reachable from the checked-out revision, even when CI fetches other refs.
exec gitleaks git --log-opts=HEAD --redact --no-banner --log-level warn --exit-code 1 "$@" .
