#!/usr/bin/env bash
#MISE description="Compare the TypeScript, Wasm, Node-API and C ABI hash kernels on Node.js"
#MISE depends=["build:native"]
set -euo pipefail
BENCH_NATIVE=1 exec node bench/native/hash.bench.ts "$@"
