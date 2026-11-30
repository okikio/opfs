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
import { decodeBlock, hash32, measureBlock, XxHash32 } from "../codec/lz4/block.ts";
import type { KernelsType, Lz4Kernel, Native, NativeBackendType } from "./types.ts";

/** The bytes as lowercase hex digits, for adapters whose kernel returns only bytes. */
export function toHex(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += byte.toString(16).padStart(2, "0");
  return text;
}

export type {
  BzipKernel,
  BzipState,
  Checksum,
  Crc64Check,
  KernelsType,
  Lz4Kernel,
  LzmaKernel,
  LzmaState,
  Native,
  NativeBackendType,
  NativeOptionsType,
  Sha256Digest,
  Xxh32Hash,
} from "./types.ts";

/** The TypeScript LZ4 kernels from `src/codec/lz4/block.ts`. */
const lz4: Lz4Kernel = Object.freeze({
  measure: measureBlock,
  decode: decodeBlock,
  hash: hash32,
  createXxh32: () => new XxHash32(),
});

/** The TypeScript kernels from `src/hash.ts` and `src/codec/lz4/block.ts`, as a {@link Native} value. */
export const pure: Native = Object.freeze({
  backend: "pure",
  crc32,
  createCrc64: () => new Crc64(),
  createSha256: () => new Sha256(),
  lz4,
});

/** The TypeScript kernels, resolved once; most readers receive no `native` option. */
const defaults: KernelsType = Object.freeze({
  backends: Object.freeze({ crc32: "pure", crc64: "pure", sha256: "pure", lz4: "pure", bzip: "pure", lzma: "pure" }),
  crc32,
  createCrc64: pure.createCrc64!,
  createSha256: pure.createSha256!,
  lz4,
  bzip: undefined,
  lzma: undefined,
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
      lz4: backend(native.lz4),
      bzip: backend(native.bzip),
      lzma: backend(native.lzma),
    },
    crc32: native.crc32 ?? crc32,
    createCrc64: native.createCrc64 ?? defaults.createCrc64,
    createSha256: native.createSha256 ?? defaults.createSha256,
    lz4: native.lz4 ?? lz4,
    bzip: native.bzip,
    lzma: native.lzma,
  };
}

/** Which backend runs each kernel for `native`. Reads no data and loads nothing. */
export function inspectNative(native?: Native): KernelsType["backends"] {
  return resolveKernels(native).backends;
}
