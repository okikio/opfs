#!/usr/bin/env bash
#MISE description="Run the browser OPFS benchmarks with Playwright"
#MISE depends=["prepare:deps"]
set -euo pipefail
# Older revisions in the stack predate this tool; the task is a no-op there rather than a failure.
[[ -e tests/browser/playwright.config.ts ]] || { echo "tests/browser/playwright.config.ts does not exist at this revision; nothing to run."; exit 0; }
export OPFS_BROWSER_MODE=benchmark
exec node node_modules/@playwright/test/cli.js test --config tests/browser/playwright.config.ts "$@"
