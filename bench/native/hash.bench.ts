/**
 * Question: how much faster are the table, Wasm, Node-API and C ABI kernels than the TypeScript kernels they replace?
 *
 * Each lane hashes the same deterministic bytes. The bitwise CRC-32 is the kernel that the slice-by-8 table replaced.
 * The Wasm lanes load `src/native/opfs.wasm`. The Node-API and FFI lanes run only when `mise run bench:native` has
 * built the addon and library into `.tmp/native` (or `OPFS_NATIVE_DIR`); `bench:local` measures the portable lanes.
 * `BENCH_LARGE=1` adds 64 MiB inputs. Every lane checks its result against the TypeScript oracle before timing.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { bench, do_not_optimize } from "mitata";
import { crc32, crc32Bitwise, Crc64, Sha256 } from "../../src/hash.ts";
import { pure } from "../../src/native/mod.ts";
import type { Native } from "../../src/native/types.ts";
import { createWasmNative } from "../../src/native/wasm.ts";
import { createNodeNative, type NodeAddon } from "../../src/native/node.ts";
import { createFfiNative, type FfiHostType } from "../../src/native/ffi.ts";
import { report } from "../harness/result.ts";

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

const folder = process.env.OPFS_NATIVE_DIR ?? join(process.cwd(), ".tmp", "native");
const library = join(
  folder,
  process.platform === "win32" ? "opfs.dll" : process.platform === "darwin" ? "libopfs.dylib" : "libopfs.so",
);

/** The backends this run can load. */
async function backends(): Promise<Native[]> {
  const result: Native[] = [
    pure,
    await createWasmNative(readFileSync(new URL("../../src/native/opfs.wasm", import.meta.url))),
  ];
  if (process.env.BENCH_NATIVE !== "1") return result;
  if (existsSync(join(folder, "opfs.node"))) {
    result.push(createNodeNative(createRequire(import.meta.url)(join(folder, "opfs.node")) as NodeAddon));
  }
  if (existsSync(library)) {
    const deno = (globalThis as { Deno?: unknown }).Deno;
    const host = deno
      ? { deno }
      : (globalThis as { Bun?: unknown }).Bun
      ? { bun: await import("bun:ffi" as string) }
      : { node: process.getBuiltinModule("node:ffi") };
    result.push(createFfiNative(library, host as FfiHostType));
  }
  return result;
}

const sizes = [4096, 1024 * 1024, ...(process.env.BENCH_LARGE === "1" ? [64 * 1024 * 1024] : [])];
const kernels = await backends();
for (const size of sizes) {
  const bytes = input(size);
  const register = crc32(bytes);
  if (crc32Bitwise(bytes) !== register) throw new Error("The bitwise CRC-32 differs from the table kernel.");
  bench(`crc32/bitwise ${size}B`, () => do_not_optimize(crc32Bitwise(bytes)));
  const check = new Crc64();
  check.update(bytes);
  const crc64 = check.hex();
  const digest = new Sha256();
  digest.update(bytes);
  const sha256 = digest.hex();
  for (const native of kernels) {
    if (native.crc32!(bytes) !== register) throw new Error(`${native.backend} crc32 differs from the oracle.`);
    const own64 = native.createCrc64!();
    own64.update(bytes);
    if (own64.hex() !== crc64) throw new Error(`${native.backend} crc64 differs from the oracle.`);
    const own256 = native.createSha256!();
    own256.update(bytes);
    if (own256.hex() !== sha256) throw new Error(`${native.backend} sha256 differs from the oracle.`);
    bench(`crc32/${native.backend} ${size}B`, () => do_not_optimize(native.crc32!(bytes)));
    bench(`crc64/${native.backend} ${size}B`, () => {
      const value = native.createCrc64!();
      value.update(bytes);
      const hex = value.hex();
      value[Symbol.dispose]?.();
      return do_not_optimize(hex);
    });
    bench(`sha256/${native.backend} ${size}B`, () => {
      const value = native.createSha256!();
      value.update(bytes);
      const hex = value.hex();
      value[Symbol.dispose]?.();
      return do_not_optimize(hex);
    });
  }
}
await report();
for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
