/**
 * The kernel backends that a native benchmark compares. The TypeScript and Wasm backends always load. The Node-API
 * and C ABI backends load only when `BENCH_NATIVE=1` and `mise run build:native` has built them into `.tmp/native`
 * (or `OPFS_NATIVE_DIR`), so `bench:local` measures only the portable lanes.
 *
 * @module
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import process from "node:process";
import { pure } from "../../src/native/mod.ts";
import type { Native } from "../../src/native/types.ts";
import { createWasmNative } from "../../src/native/wasm.ts";
import { createNodeNative, type NodeAddon } from "../../src/native/node.ts";
import { createFfiNative, type FfiHostType } from "../../src/native/ffi.ts";

const folder = process.env.OPFS_NATIVE_DIR ?? join(process.cwd(), ".tmp", "native");
const library = join(
  folder,
  process.platform === "win32" ? "opfs.dll" : process.platform === "darwin" ? "libopfs.dylib" : "libopfs.so",
);

/** The backends this run can load. */
export async function backends(): Promise<Native[]> {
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
