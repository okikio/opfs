/**
 * Checksum and digest kernels in the `opfs.wasm` core module, for every host that runs WebAssembly.
 *
 * The module ships beside this file as `src/native/opfs.wasm` (built from `crates/wasm`). Nothing is fetched or
 * compiled at import: the caller passes the module bytes, a `Response` or a compiled `WebAssembly.Module`.
 *
 * ```ts
 * import { createWasmNative } from "@okikio/opfs/native/wasm";
 *
 * using native = await createWasmNative(await fetch(new URL("./opfs.wasm", import.meta.url)));
 * const state = native.crc32(new TextEncoder().encode("123456789"));
 * console.log(((state ^ 0xffffffff) >>> 0).toString(16)); // "cbf43926"
 * ```
 *
 * The instance owns its linear memory. Each call copies the input into module memory, at most 1 MiB at a time, and
 * frees it before the call returns, so no view into module memory outlives a call. A state closes when its object is
 * collected. `[Symbol.dispose]()` closes every open state; later calls throw a `TypeError`.
 *
 * @module
 */
import { toHex } from "./mod.ts";
import type { Crc64Check, Native, Sha256Digest } from "./types.ts";

/** The protocol version of `crates/wasm` that this adapter speaks. */
export const WASM_ABI_VERSION = 1;

/** The largest input that one module call receives. Larger inputs are fed in parts of this size. */
const PART_BYTES = 1024 * 1024;

/** The exports of `opfs.wasm`, protocol version 1. */
interface ExportsType {
  readonly memory: WebAssembly.Memory;
  opfs_abi_version(): number;
  opfs_alloc(length: number): number;
  opfs_free(pointer: number, length: number): void;
  opfs_crc32(pointer: number, length: number, state: number): number;
  opfs_crc64_open(): number;
  opfs_sha256_open(): number;
  opfs_update(handle: number, pointer: number, length: number): number;
  opfs_reset(handle: number): number;
  opfs_finish(handle: number, out: number): number;
  opfs_close(handle: number): number;
}

/** Kernels in one Wasm instance. Dispose it to close its states. */
export interface WasmNative extends Native, Disposable {
  /** Where the kernels run. */
  readonly backend: "wasm";
  /** Advances a CRC-32 register over `bytes`, as `crc32` in `src/hash.ts` does. */
  readonly crc32: (bytes: Uint8Array, state?: number) => number;
  /** Opens a CRC-64/XZ check. */
  readonly createCrc64: () => Crc64Check;
  /** Opens a SHA-256 digest. */
  readonly createSha256: () => Sha256Digest;
}

/** What `createWasmNative()` accepts: module bytes, a response that holds them, or a compiled module. */
export type WasmSourceType = BufferSource | Response | WebAssembly.Module;

/** Instantiates `opfs.wasm` from `source` and returns its kernels. Throws when the protocol version differs. */
export async function createWasmNative(source: WasmSourceType): Promise<WasmNative> {
  const module = source instanceof WebAssembly.Module
    ? source
    : await WebAssembly.compile(source instanceof Response ? await source.arrayBuffer() : source);
  const instance = await WebAssembly.instantiate(module, {});
  const exports = instance.exports as unknown as ExportsType;
  const version = exports.opfs_abi_version();
  if (version !== WASM_ABI_VERSION) {
    throw new TypeError(`opfs.wasm speaks protocol ${version}; this adapter needs ${WASM_ABI_VERSION}.`);
  }
  const open = new Set<number>();
  let disposed = false;
  // A reader drops a state without closing it, so the state closes when its wrapper is collected.
  const collected = new FinalizationRegistry<number>((handle) => {
    if (!disposed && open.delete(handle)) exports.opfs_close(handle);
  });

  const live = () => {
    if (disposed) throw new TypeError("The Wasm kernels were disposed.");
  };
  /** Copies each part of `bytes` into module memory, runs `call` on it, and frees it. */
  const parts = (bytes: Uint8Array, call: (pointer: number, length: number) => void) => {
    for (let at = 0; at < bytes.length || at === 0; at += PART_BYTES) {
      const part = bytes.subarray(at, at + PART_BYTES);
      if (part.length === 0) return call(0, 0);
      const pointer = exports.opfs_alloc(part.length);
      if (pointer === 0) throw new RangeError("opfs.wasm could not allocate input memory.");
      try {
        // Allocation can grow memory, which detaches older views, so the view is made after it.
        new Uint8Array(exports.memory.buffer, pointer, part.length).set(part);
        call(pointer, part.length);
      } finally {
        exports.opfs_free(pointer, part.length);
      }
    }
  };
  const status = (code: number) => {
    if (code < 0) throw new TypeError(code === -1 ? "The kernel state is closed." : "opfs.wasm refused a range.");
  };
  /** Opens one state and wraps it as a checksum. `size` is the length of its result. */
  const state = (handle: number, size: number) => {
    if (handle === 0) throw new RangeError("opfs.wasm has too many open states.");
    open.add(handle);
    let closed = false;
    const alive = () => {
      live();
      if (closed) throw new TypeError("The kernel state is closed.");
    };
    const shut = () => {
      if (closed || disposed) return;
      closed = true;
      if (open.delete(handle)) exports.opfs_close(handle);
    };
    const finish = () => {
      alive();
      const out = exports.opfs_alloc(size);
      try {
        status(exports.opfs_finish(handle, out));
        return new Uint8Array(exports.memory.buffer, out, size).slice();
      } finally {
        exports.opfs_free(out, size);
      }
    };
    return {
      reset: () => {
        alive();
        status(exports.opfs_reset(handle));
      },
      update: (bytes: Uint8Array) => {
        alive();
        parts(bytes, (pointer, length) => status(exports.opfs_update(handle, pointer, length)));
      },
      finish,
      shut,
    };
  };

  return {
    backend: "wasm",
    crc32(bytes, start = 0xffffffff) {
      live();
      let crc = start >>> 0;
      parts(bytes, (pointer, length) => {
        crc = exports.opfs_crc32(pointer, length, crc) >>> 0;
      });
      return crc;
    },
    createCrc64() {
      live();
      const handle = exports.opfs_crc64_open();
      const { reset, update, finish, shut } = state(handle, 8);
      const check: Crc64Check = {
        reset,
        update,
        [Symbol.dispose]: shut,
        hex() {
          const value = new DataView(finish().buffer).getBigUint64(0, true);
          return value.toString(16).padStart(16, "0");
        },
      };
      collected.register(check, handle);
      return check;
    },
    createSha256() {
      live();
      const handle = exports.opfs_sha256_open();
      const { reset, update, finish, shut } = state(handle, 32);
      const digest: Sha256Digest = {
        reset,
        update,
        digest: finish,
        hex: () => toHex(finish()),
        [Symbol.dispose]: shut,
      };
      collected.register(digest, handle);
      return digest;
    },
    [Symbol.dispose]() {
      if (disposed) return;
      disposed = true;
      for (const handle of open) exports.opfs_close(handle);
      open.clear();
    },
  };
}
