/** Node adapter loading and artifact reads for local tests and benchmarks. @module */
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { env, getBuiltinModule, platform } from "node:process";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createFfiNative, type FfiHostType } from "#src/native/ffi.ts";
import { createNodeNative } from "#src/native/node.ts";
import type { S3MultipartKernel } from "#src/backend/s3/plan.ts";
import { createWasmNative } from "#src/native/wasm.ts";

const require = createRequire(import.meta.url);

/** Host-side artifact representation. */
export type WasmDeliveryType = "file" | "inline" | "gzip";

/** The cross-product includes both instruction sets under each delivery path. */
export const wasmDeliveries = ["file", "inline", "gzip"] satisfies WasmDeliveryType[];
/** The instruction sets produced by the Rust build. */
export const wasmVariants = ["scalar", "simd"] satisfies WasmVariantType[];

/** Prepares Wasm before a test or measured callback starts. */
export async function openWasm(delivery: WasmDeliveryType, variant: WasmVariantType) {
  switch (delivery) {
    case "inline":
      return await createRawEmbeddedWasmNative(variant);
    case "gzip":
      return await createEmbeddedWasmNative(variant);
    case "file": {
      const file = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
      return await createWasmNative(await readFile(new URL(`../src/native/${file}`, import.meta.url)));
    }
  }
}

/** Loads the local Node-API artifact. */
export function openAddon() {
  return createNodeNative(require(resolve(env.OPFS_NATIVE_DIR ?? ".tmp/native", "opfs.node")));
}

/** Runs the C ABI either in process or through the independent C test host. */
export function openFfi(s3Multipart = false): Partial<S3MultipartKernel> & {
  checkS3(frame: Uint8Array): number;
  [Symbol.dispose](): void;
} {
  const executable = env.OPFS_SILO_C_HOST;
  if (executable) {
    return {
      checkS3(frame) {
        const result = spawnSync(executable, { input: frame, encoding: "utf8", timeout: 3000 });
        if (result.status !== 0 || !/^-?\d+\s*$/u.test(result.stdout)) {
          throw new Error("C ABI test host did not return a status.");
        }
        return Number(result.stdout);
      },
      [Symbol.dispose]() {},
    };
  }
  const name = platform === "darwin" ? "libopfs.dylib" : platform === "win32" ? "opfs.dll" : "libopfs.so";
  const host = { node: getBuiltinModule("node:ffi") } as unknown as FfiHostType;
  return createFfiNative(resolve(env.OPFS_NATIVE_DIR ?? ".tmp/native", name), host, { s3: true, s3Multipart });
}
