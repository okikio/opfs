#!/usr/bin/env bash
#MISE description="Compare the TypeScript, Wasm, Node-API and C ABI hash, LZ4, BZip2, LZMA and XZ kernels on Node.js"
#MISE depends=["build:native", "prepare:deps", "prepare:fixtures"]
set -euo pipefail
export BENCH_NATIVE=1
node bench/native/hash.bench.ts "$@"
node bench/native/lz4.bench.ts "$@"
node bench/native/bzip.bench.ts "$@"
node bench/native/lzma.bench.ts "$@"
exec node bench/native/xz.bench.ts "$@"
