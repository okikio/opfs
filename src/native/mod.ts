/**
 * Choose native, Wasm or pure TypeScript checksum and digest kernels.
 *
 * Nothing here loads a module or detects a host. The caller builds one {@link Native} value, with
 * `createWasmNative` from `@okikio/opfs/native/wasm`, `createNodeNative` from `@okikio/opfs/native/node` or
 * `createFfiNative` from `@okikio/opfs/native/ffi`, and passes it to a reader as `native`. Without it, readers
 * use the TypeScript kernels, byte for byte as before.
 *
 * ```ts
 * import { pure, resolveKernels } from "@okikio/opfs/native";
 *
 * const kernels = resolveKernels({ backend: "wasm" });
 * console.log(kernels.backends.crc32); // "pure": the value supplies no crc32 kernel
 * console.log(resolveKernels(pure).backends);
 * ```
 *
 * @module
 */
import { crc32, Crc64, Sha256 } from "../hash.ts";
import type { KernelsType, Native, NativeBackendType } from "./types.ts";

/** The bytes as lowercase hex digits, for adapters whose kernel returns only bytes. */
export function toHex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return text;
}

export type {
  Checksum,
  Crc64Check,
  KernelsType,
  Native,
  NativeBackendType,
  NativeOptionsType,
  Sha256Digest,
} from "./types.ts";

/** The TypeScript kernels from `src/hash.ts`, as a {@link Native} value. */
export const pure: Native = Object.freeze({
  backend: "pure",
  crc32,
  createCrc64: () => new Crc64(),
  createSha256: () => new Sha256(),
});

/** The TypeScript kernels, resolved once; most readers receive no `native` option. */
const defaults: KernelsType = Object.freeze({
  backends: Object.freeze({ crc32: "pure", crc64: "pure", sha256: "pure" }),
  crc32,
  createCrc64: pure.createCrc64!,
  createSha256: pure.createSha256!,
});

/** Fills each kernel that `native` does not supply with the TypeScript kernel, and records which backend runs it. */
export function resolveKernels(native?: Native): KernelsType {
  if (native === undefined || native === pure) return defaults;
  const backend = (supplied: unknown): NativeBackendType => supplied ? native.backend : "pure";
  return {
    backends: {
      crc32: backend(native.crc32),
      crc64: backend(native.createCrc64),
      sha256: backend(native.createSha256),
    },
    crc32: native.crc32 ?? crc32,
    createCrc64: native.createCrc64 ?? defaults.createCrc64,
    createSha256: native.createSha256 ?? defaults.createSha256,
  };
}

/** Which backend runs each kernel for `native`. Reads no data and loads nothing. */
export function inspectNative(native?: Native): KernelsType["backends"] {
  return resolveKernels(native).backends;
}
