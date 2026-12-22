/** Synchronous callback registration and short-lived destination views for XAR FFI. @module */
import type { FfiHostType } from "./ffi.ts";

/** The positional ABI uses fixed-width integers for the offset and span width. */
export type XarReadCallback = (context: unknown, offset: bigint, destination: unknown, length: number) => number;

/** A callback registration retained only for the synchronous native call that borrows it. */
export interface XarCallbackRegistration {
  /** Native callback address passed to the library for the lifetime of this registration. */
  readonly pointer: unknown;
  /** Release the native callback registration after the borrowing call returns. */
  close(): void;
}

/** Deno objects are injected by the caller along with dlopen. */
export interface DenoXarCallbacks {
  /** Deno constructor for a synchronous C callback with a u64 offset and u32 byte count. */
  readonly UnsafeCallback?: new (
    definition: { readonly parameters: readonly ["pointer", "u64", "pointer", "u32"]; readonly result: "i32" },
    callback: XarReadCallback,
  ) => XarCallbackRegistration;
  /** Deno view over the native destination. Its buffer is only used during the callback. */
  readonly UnsafePointerView?: new (pointer: never) => { getArrayBuffer(length: number): ArrayBuffer };
}

/** Bun positional calls use a synchronous JSCallback. */
export interface BunXarCallbacks {
  /** Bun constructor for the synchronous positional read callback. */
  readonly JSCallback?: new (
    callback: XarReadCallback,
    signature: { readonly args: readonly ["ptr", "u64", "ptr", "u32"]; readonly returns: "i32" },
  ) => { readonly ptr: number | null; close(): void };
  /** Borrow the Bun destination bytes for the callback duration. */
  readonly toArrayBuffer?: (pointer: never, offset: number, length: number) => ArrayBuffer;
}

/** Node's FFI attaches each callback to the loaded library. */
export interface NodeXarLibrary {
  /** Register a synchronous read callback with this Node FFI library and return its address. */
  registerCallback?(
    signature: { readonly arguments: readonly ["pointer", "uint64", "pointer", "uint32"]; readonly return: "int32" },
    callback: XarReadCallback,
  ): bigint;
  /** Release a callback previously registered with this library. */
  unregisterCallback?(pointer: bigint): void;
}

/** These views remain private to the callback and never reach the source object. */
export interface XarCallbacksType {
  register(callback: XarReadCallback): XarCallbackRegistration;
  write(pointer: unknown, bytes: Uint8Array): void;
}

/** Select the callbacks available on the injected host without discovering globals. */
export function xarCallbacks(host: FfiHostType, library?: NodeXarLibrary): XarCallbacksType | undefined {
  if ("deno" in host) {
    const { UnsafeCallback, UnsafePointerView } = host.deno;
    if (!UnsafeCallback || !UnsafePointerView) return undefined;
    return {
      register: (callback) =>
        new UnsafeCallback({ parameters: ["pointer", "u64", "pointer", "u32"], result: "i32" }, callback),
      write(pointer, bytes) {
        new Uint8Array(new UnsafePointerView(pointer as never).getArrayBuffer(bytes.length)).set(bytes);
      },
    };
  }
  if ("bun" in host) {
    const { JSCallback, toArrayBuffer } = host.bun;
    if (!JSCallback || !toArrayBuffer) return undefined;
    return {
      register(callback) {
        const handle = new JSCallback(callback, { args: ["ptr", "u64", "ptr", "u32"], returns: "i32" });
        return { pointer: handle.ptr, close: () => handle.close() };
      },
      write(pointer, bytes) {
        new Uint8Array(toArrayBuffer(pointer as never, 0, bytes.length)).set(bytes);
      },
    };
  }
  const { exportArrayBufferView } = host.node;
  const register = library?.registerCallback?.bind(library);
  const unregister = library?.unregisterCallback?.bind(library);
  if (!register || !unregister || !exportArrayBufferView) return undefined;
  return {
    register(callback) {
      const pointer = register(
        { arguments: ["pointer", "uint64", "pointer", "uint32"], return: "int32" },
        callback,
      );
      return { pointer, close: () => unregister(pointer) };
    },
    write(pointer, bytes) {
      exportArrayBufferView(bytes, pointer as bigint, bytes.length);
    },
  };
}
