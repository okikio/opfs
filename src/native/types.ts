/**
 * Contracts for native, Wasm and pure TypeScript kernels.
 *
 * A {@link Native} value supplies some or all of the checksum and digest kernels that format readers use. A reader
 * that receives one uses its kernels and falls back to the TypeScript kernel for any that it does not supply. Every
 * kernel must give the same bytes as the TypeScript kernel in `src/hash.ts`.
 *
 * @module
 */

/** An incremental check or digest that follows a message in chunks. */
export interface Checksum {
  /** Starts a new message. */
  reset(): void;
  /** Adds the next bytes of the message. The bytes are borrowed only for the call. */
  update(bytes: Uint8Array): void;
  /**
   * Closes a Wasm or native state now, instead of when the garbage collector collects it. Later calls throw a
   * `TypeError`. The TypeScript kernels hold no outside state and have no such method. A caller that opens states in
   * a loop calls it, because a module holds at most 65,535 open states.
   */
  readonly [Symbol.dispose]?: () => void;
}

/** An incremental CRC-64/XZ check, the same contract as `Crc64` in `src/hash.ts`. */
export interface Crc64Check extends Checksum {
  /** The check as sixteen lowercase hex digits, high word first. The register is not reset. */
  hex(): string;
}

/** An incremental SHA-256 digest, the same contract as `Sha256` in `src/hash.ts`. */
export interface Sha256Digest extends Checksum {
  /** The 32-byte digest of the message. Call `digest()` or `hex()` once per message, then `reset()`. */
  digest(): Uint8Array;
  /** The digest as 64 lowercase hex digits. Call it or `digest()` once per message, then `reset()`. */
  hex(): string;
}

/** Where a set of kernels runs. */
export type NativeBackendType = "pure" | "wasm" | "node" | "ffi";

/**
 * A set of checksum and digest kernels. Each kernel is optional; a reader uses the TypeScript kernel for a missing
 * one. Omit a kernel to turn it off.
 */
export interface Native {
  /** Where the kernels run. */
  readonly backend: NativeBackendType;
  /** Advances a CRC-32 register over `bytes`. The register starts at `0xffffffff`; the caller applies the final XOR. */
  readonly crc32?: (bytes: Uint8Array, state?: number) => number;
  /** Opens a CRC-64/XZ check. */
  readonly createCrc64?: () => Crc64Check;
  /** Opens a SHA-256 digest. */
  readonly createSha256?: () => Sha256Digest;
}

/** A complete set of kernels: a {@link Native} value with the TypeScript kernels in place of any missing one. */
export interface KernelsType {
  /** The backend of each kernel, so `plan()` and tests can report which code runs. */
  readonly backends: {
    readonly crc32: NativeBackendType;
    readonly crc64: NativeBackendType;
    readonly sha256: NativeBackendType;
  };
  /** The CRC-32 kernel to use. */
  readonly crc32: (bytes: Uint8Array, state?: number) => number;
  /** Opens a CRC-64/XZ check with the kernel to use. */
  readonly createCrc64: () => Crc64Check;
  /** Opens a SHA-256 digest with the kernel to use. */
  readonly createSha256: () => Sha256Digest;
}

/** Options for a reader that can use native kernels. */
export interface NativeOptionsType {
  /** Checksum and digest kernels to use. Default: the TypeScript kernels. */
  readonly native?: Native;
}
