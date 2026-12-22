/**
 * The kernel backends that a native benchmark compares. The TypeScript and Wasm backends always load. The Node-API
 * and C ABI backends load only when `BENCH_NATIVE=1` and `mise run build:native` has built them into `.tmp/native`
 * (or `OPFS_NATIVE_DIR`), so `bench:local` measures only the portable lanes.
 *
 * @module
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { cwd, env, getBuiltinModule, platform } from "node:process";
import { openWasm } from "#harness/native.ts";
import { pure } from "#src/native/mod.ts";
import type { Native } from "#src/native/types.ts";
import { createNodeNative, type NodeAddon } from "#src/native/node.ts";
import { createFfiNative, type FfiHostType } from "#src/native/ffi.ts";

const folder = env.OPFS_NATIVE_DIR ?? join(cwd(), ".tmp", "native");
const library = join(
  folder,
  platform === "win32" ? "opfs.dll" : platform === "darwin" ? "libopfs.dylib" : "libopfs.so",
);

/** The backends this run can load. */
export async function backends(
  options?: Pick<
    NonNullable<Parameters<typeof createFfiNative>[2]>,
    | "lz4Frame"
    | "lz4FrameAdmission"
    | "lz4FrameParallel"
    | "lz4Write"
    | "lz4WriteDictionary"
    | "lz4WriteDictionaryParallel"
    | "lz4Legacy"
    | "lz4LegacyParallel"
    | "bzipStream"
    | "bzipWrite"
    | "bzipWriteParallel"
    | "bzipWriteThreaded"
    | "bzipParallel"
    | "lzipWrite"
    | "lzipWriteParallel"
    | "snappyWrite"
    | "snappyWriteParallel"
  >,
): Promise<Native[]> {
  const result: Native[] = [
    pure,
    await openWasm("file", "scalar"),
  ];
  if (env.BENCH_NATIVE !== "1") return result;
  if (existsSync(join(folder, "opfs.node"))) {
    result.push(createNodeNative(createRequire(import.meta.url)(join(folder, "opfs.node")) as NodeAddon));
  }
  if (existsSync(library)) {
    const deno = (globalThis as { Deno?: unknown }).Deno;
    const host = deno
      ? { deno }
      : (globalThis as { Bun?: unknown }).Bun
      ? { bun: await import("bun:ffi" as string) }
      : { node: getBuiltinModule("node:ffi") };
    result.push(createFfiNative(library, host as FfiHostType, options));
  }
  return result;
}
