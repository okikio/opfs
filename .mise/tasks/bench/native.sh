#!/usr/bin/env bash
#MISE description="Compare the TypeScript, Wasm, Node-API and C ABI hash and LZ4 kernels on Node.js"
#MISE depends=["build:native"]
set -euo pipefail
export BENCH_NATIVE=1
node bench/native/hash.bench.ts "$@"
exec node bench/native/lz4.bench.ts "$@"
