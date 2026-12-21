#!/usr/bin/env bash
#MISE description="Run the Rust kernel and adapter tests under Miri to catch undefined behavior in unsafe code"
#MISE depends=[]
set -euo pipefail
# Miri needs a nightly toolchain. One dated nightly keeps the result reproducible; rust-toolchain.toml still owns the
# stable toolchain that builds the shipped artifacts. The Node-API crate is left out: it needs a Node.js host.
nightly="nightly-2026-11-28"
if ! rustup run "$nightly" cargo miri --version >/dev/null 2>&1; then
  rustup toolchain install "$nightly" --profile minimal --component miri,rust-src
fi
exec cargo "+$nightly" miri test --locked -p opfs-core --all-features -p opfs-wasm -p opfs-ffi -p opfs-s3
