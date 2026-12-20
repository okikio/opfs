#!/usr/bin/env bash
#MISE description="Test pinned ecosystem consumers (unstorage, db0, RxDB) from a clean install"
#MISE depends=["prepare:deps"]
set -euo pipefail
exec node tools/testing/ecosystems.ts
