#!/usr/bin/env bash
#MISE description="Run the Rust kernel tests"
#MISE depends=[]
set -euo pipefail
exec cargo test --workspace --all-features --locked
