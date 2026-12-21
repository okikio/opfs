/**
 * Question: how much faster are the table, Wasm, Node-API and C ABI kernels than the TypeScript kernels they replace?
 *
 * Each lane hashes the same deterministic bytes. The bitwise CRC-32 is the kernel that the slice-by-8 table replaced.
 * The Wasm lanes load `src/native/opfs.wasm`. The Node-API and FFI lanes run only when `mise run bench:native` has
 * built the addon and library into `.tmp/native` (or `OPFS_NATIVE_DIR`); `bench:local` measures the portable lanes.
 * `BENCH_LARGE=1` adds 64 MiB inputs. The native test family checks checksum and digest equivalence separately.
 */
import { env } from "node:process";
import { bench, do_not_optimize } from "mitata";
import { crc32Bitwise } from "#src/hash.ts";
import { backends } from "./backends.ts";
import { type BenchState, report } from "#bench/harness/result.ts";

/** Deterministic bytes, so every lane hashes the same input. */
function input(length: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = 0x9e3779b9;
  for (let at = 0; at < length; at++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[at] = state & 255;
  }
  return out;
}

const sizes = [4096, 1024 * 1024, ...(env.BENCH_LARGE === "1" ? [64 * 1024 * 1024] : [])];
const kernels = await backends();
bench("crc32 bitwise $size bytes", function* (state: BenchState<{ size: number }>) {
  const bytes = input(state.get("size"));
  yield () => do_not_optimize(crc32Bitwise(bytes));
}).args("size", sizes);

const byName = new Map(kernels.map((native) => [native.backend, native]));
const algorithms = {
  crc32: (native: typeof kernels[number], bytes: Uint8Array) => native.crc32!(bytes),
  crc64: (native: typeof kernels[number], bytes: Uint8Array) => {
    const value = native.createCrc64!();
    try {
      value.update(bytes);
      return value.hex();
    } finally {
      value[Symbol.dispose]?.();
    }
  },
  sha256: (native: typeof kernels[number], bytes: Uint8Array) => {
    const value = native.createSha256!();
    try {
      value.update(bytes);
      return value.hex();
    } finally {
      value[Symbol.dispose]?.();
    }
  },
};
bench("$algorithm $backend $size bytes", function* (
  state: BenchState<{ algorithm: keyof typeof algorithms; backend: typeof kernels[number]["backend"]; size: number }>,
) {
  const bytes = input(state.get("size"));
  const native = byName.get(state.get("backend"))!;
  const measure = algorithms[state.get("algorithm")];
  yield () => do_not_optimize(measure(native, bytes));
}).args({ algorithm: Object.keys(algorithms), backend: [...byName.keys()], size: sizes });

try {
  await report();
} finally {
  for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
}
