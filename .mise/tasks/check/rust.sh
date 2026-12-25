#!/usr/bin/env bash
#MISE description="Check Rust formatting and Clippy lints for the host and Wasm targets"
#MISE depends=[]
set -euo pipefail
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features --locked -- -D warnings
exec cargo clippy -p opfs-core -p opfs-wasm -p opfs-s3 -p opfs-sqlite --target wasm32-unknown-unknown --locked -- -D warnings
