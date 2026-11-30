#!/usr/bin/env bash
#MISE description="Compare the TypeScript, Wasm, Node-API and C ABI hash, LZ4 and BZip2 kernels on Node.js"
#MISE depends=["build:native"]
set -euo pipefail
export BENCH_NATIVE=1
node bench/native/hash.bench.ts "$@"
node bench/native/lz4.bench.ts "$@"
exec node bench/native/bzip.bench.ts "$@"
