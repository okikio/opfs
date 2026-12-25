#!/usr/bin/env bash
#MISE description="Check that every shipped form of SQLite matches its source"
#MISE depends=[]
set -euo pipefail
exec node tools/native/sqlite.ts check
