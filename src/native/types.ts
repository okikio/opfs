/**
 * Contracts for native, Wasm and pure TypeScript kernels.
 *
 * A {@link Native} value supplies some or all of the checksum and digest kernels that format readers use. A reader
 * that receives one uses its kernels and falls back to the TypeScript kernel for any that it does not supply. Every
 * kernel must give the same bytes as the TypeScript kernel in `src/hash.ts`.
 *
 * @module
 */

import type {
  CreateBzipStreamSession,
  CreateBzipThreadedWriter,
  CreateBzipWriter,
  ReadBzipParallel,
  WriteBzipParallel,
} from "./bzip.ts";
import type { SnappyChunkRead, SnappyChunkWrite, SnappyParallelRead, SnappyParallelWrite } from "./snappy.ts";
import type { LzipMemberRead, LzipMemberWrite, LzipParallelWrite } from "./lzip.ts";
import type { LzoBlockRead, LzoBlockWrite } from "./lzo.ts";
import type {
  CreateDeflateDecoder,
  CreateDeflateEncoder,
  CreateGzipMembersDecoder,
  CreateZlibDictionaryDecoder,
  CreateZlibDictionaryEncoder,
  DeflateParallelWrite,
  ZlibDictionaryParallelWrite,
} from "./deflate.ts";

import type {
  CreateLegacyLz4Writer,
  CreateLz4DictionaryWriter,
  CreateLz4FrameDecoder,
  CreateLz4SequenceSession,
  CreateLz4ThreadedWriter,
  CreateLz4Writer,
  ReadLz4FrameParallel,
  WriteLegacyLz4FrameParallel,
  WriteLz4FrameParallel,
} from "./lz4.ts";

export type { LzoBlockRead, LzoBlockWrite } from "./lzo.ts";
export type { LzipMemberRead, LzipMemberWrite, LzipParallelWrite } from "./lzip.ts";
export type { SnappyChunkRead, SnappyChunkWrite, SnappyParallelRead, SnappyParallelWrite } from "./snappy.ts";
export type {
  CreateDeflateDecoder,
  CreateDeflateEncoder,
  CreateGzipMembersDecoder,
  CreateZlibDictionaryDecoder,
  CreateZlibDictionaryEncoder,
  DeflateParallelWrite,
  ZlibDictionaryParallelWrite,
} from "./deflate.ts";
export type { BzipStreamStepType, CreateBzipStreamSession, ReadBzipParallel } from "./bzip.ts";
export type {
  BzipParallelWriteOptionsType,
  BzipParallelWriteResultType,
  BzipWriterLimitsType,
  BzipWriterType,
  BzipWriteStepType,
  CreateBzipThreadedWriter,
  CreateBzipWriter,
  WriteBzipParallel,
} from "./bzip.ts";
export type {
  CreateLegacyLz4Writer,
  CreateLz4DictionaryWriter,
  CreateLz4FrameDecoder,
  CreateLz4SequenceSession,
  CreateLz4ThreadedWriter,
  CreateLz4Writer,
  Lz4DictionarySessionType,
  Lz4FrameDecoderType,
  Lz4FrameLimitsType,
  Lz4FrameOfferType,
  Lz4FrameStepType,
  Lz4LegacyParallelWriterOptionsType,
  Lz4LegacyWriterLimitsType,
  Lz4ParallelFrameOptionsType,
  Lz4ParallelWriterOptionsType,
  Lz4SequenceLimitsType,
  Lz4SequenceOfferType,
  Lz4SequenceSessionType,
  Lz4SequenceStepType,
  Lz4WriterLimitsType,
  Lz4WriterSessionType,
  Lz4WriteStepType,
  ReadLz4FrameParallel,
  WriteLegacyLz4FrameParallel,
  WriteLz4FrameParallel,
} from "./lz4.ts";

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

/** An incremental XXH32 hash with seed zero, the same contract as `XxHash32` in `src/codec/lz4/block.ts`. */
export interface Xxh32Hash extends Checksum {
  /** The hash of the bytes so far, as an unsigned 32-bit number. The state is not reset. */
  digest(): number;
}

/**
 * The LZ4 block kernels that `createLz4Decoder` calls for each block. The frame, the source reads and the work
 * ledger stay in TypeScript, so every backend charges the same work.
 *
 * A bad block throws the `FormatError` that `blockError()` in `src/codec/lz4/block.ts` builds, with the same message
 * as the TypeScript kernel.
 */
export interface Lz4Kernel {
  /** Validates one block that follows `history` bytes of earlier output and returns its decoded size (≤ `maximum`). */
  measure(block: Uint8Array, history: number, maximum: number): number;
  /** Decodes one block into a new array of `length` bytes, the size that `measure` returned. Matches read `history`. */
  decode(block: Uint8Array, history: Uint8Array, length: number): Uint8Array;
  /** The XXH32 of `bytes` with seed zero, for block checksums. */
  hash(bytes: Uint8Array): number;
  /** Opens an incremental XXH32, for the content checksum. */
  createXxh32(): Xxh32Hash;
}

/**
 * The status base of the Wasm and C ABI LZ4 exports and of the Node-API addon's errors: block error code `e` (an index
 * into `LZ4_ERRORS`) is reported as `LZ4_STATUS_BASE - e`. It matches `ERROR_BASE` in `crates/core/src/lz4.rs`.
 */
export const LZ4_STATUS_BASE: number = -16;

/** The raw core-module ABI version used by private and imported-memory Wasm. */
export const WASM_ABI_VERSION = 1;

/**
 * One BZip2 stream's block kernel, from {@link BzipKernel.open}. The decoder keeps the headers, the source reads,
 * the yields and the work ledger, and calls {@link BzipState.run} for the four hot phases of each block. Each phase
 * charges steps and decoded bytes in the same order as the TypeScript loop and returns where that loop awaits, so
 * the counters and the first error are the same on every backend. See `crates/core/src/bzip.rs`.
 */
export interface BzipState {
  /**
   * Starts a block: the used byte values, the selectors, `trees` tables of `alphabet.length + 2` code lengths, and
   * the BWT origin. Throws a `TypeError` when the shapes disagree.
   */
  start(alphabet: Uint8Array, selectors: Uint8Array, lengths: Uint8Array, trees: number, origin: number): void;
  /**
   * Runs phase `op` (0 symbols, 1 invert, 2 verify, 3 emit) and returns its status: 0 done, 1 need input, 2 yield,
   * or `BZIP_STATUS_BASE - e` for error `e`. `numbers` holds the nine counters of `Bzip::call` and is updated in
   * place. `window` holds the packed bits from bit `bit` of its first byte. An emit fills `out`; pass the same array
   * again after a yield. `out` is complete only when the status is 0.
   */
  run(op: number, window: Uint8Array, bit: number, numbers: Float64Array, out?: Uint8Array): number;
  /** Closes a Wasm or native state now. */
  readonly [Symbol.dispose]?: () => void;
}

/** The BZip2 block kernel that `createBzipDecoder` uses when a {@link Native} value supplies one. */
export interface BzipKernel {
  /** Opens a state for blocks of at most `blockBytes` (1..900,000) transformed bytes. */
  open(blockBytes: number): BzipState;
}

/**
 * The status base of the BZip2 kernel: error `e` is reported as `BZIP_STATUS_BASE - e`. It matches `ERROR_BASE` in
 * `crates/core/src/bzip.rs`.
 */
export const BZIP_STATUS_BASE: number = -16;

/**
 * One LZMA or LZMA2 stream's kernel, from {@link LzmaKernel.open}. It owns the dictionary, the probability model and
 * the range coder. The decoder keeps the headers, the LZMA2 chunk headers, the source reads, the termination checks
 * and the work ledger, and calls {@link LzmaState.call} for the symbol loop. The loop charges work in the same order
 * as the TypeScript loop and returns where that loop awaits, so the counters and the first error are the same on
 * every backend. See `crates/core/src/lzma.rs`.
 */
export interface LzmaState {
  /**
   * Runs operation `op` (0 run, 1 properties, 2 reset, 3 reset dictionary, 4 start the range coder, 5 start an
   * LZMA2 chunk) and returns its status: 0 done, 1 need input, 2 need chunk, or `LZMA_STATUS_BASE - e` for error
   * `e`. `numbers` holds the twenty counters of `Lzma::call` and is updated in place. `window` holds the buffered
   * packed bytes, and a run writes into `out` from its start; `numbers[9]` reports how many bytes it wrote.
   */
  call(op: number, window: Uint8Array, numbers: Float64Array, out?: Uint8Array): number;
  /** Closes a Wasm or native state now. */
  readonly [Symbol.dispose]?: () => void;
}

/** The LZMA kernel that `createLzmaDecoder` uses when a {@link Native} value supplies one. */
export interface LzmaKernel {
  /** Opens a state with a dictionary of `dictionaryBytes` (1 byte to 64 MiB). */
  open(dictionaryBytes: number): LzmaState;
}

/**
 * The status base of the LZMA kernel: error `e` is reported as `LZMA_STATUS_BASE - e`. It matches `ERROR_BASE` in
 * `crates/core/src/lzma.rs`.
 */
export const LZMA_STATUS_BASE: number = -16;

/** Where a set of kernels runs. */
export type NativeBackendType = "pure" | "wasm" | "node" | "ffi";

/**
 * A set of checksum and digest kernels. Each kernel is optional; a reader uses the TypeScript kernel for a missing
 * one. Omit a kernel to turn it off.
 */
export interface Native {
  /** Where the kernels run. */
  readonly backend: NativeBackendType;
  /** Decodes a raw LZO1X block with a caller-supplied exact decoded length. */
  readonly readLzoBlock?: LzoBlockRead;
  /** Encodes a raw version 0 LZO1X block within a caller-supplied byte limit. */
  readonly writeLzoBlock?: LzoBlockWrite;
  /** Verifies one complete buffered Lzip member. */
  readonly readLzipMember?: LzipMemberRead;
  /** Encodes one complete buffered Lzip member within the supplied capacity. */
  readonly writeLzipMember?: LzipMemberWrite;
  /** Encodes a bounded concatenated Lzip archive with scoped native lanes. */
  readonly writeLzipParallel?: LzipParallelWrite;
  /** Verifies and decodes one Snappy data chunk body. */
  readonly readSnappyChunk?: SnappyChunkRead;
  /** Writes one owned Snappy data packet before the caller publishes it. */
  readonly writeSnappyChunk?: SnappyChunkWrite;
  /** Verifies one complete Snappy frame with scoped native lanes. */
  readonly readSnappyParallel?: SnappyParallelRead;
  /** Writes a complete owned Snappy frame with scoped native lanes. */
  readonly writeSnappyParallel?: SnappyParallelWrite;
  /** Admits a known-size S3 multipart transfer from a 27-byte frame into a 12-byte plan. */
  readonly planS3Multipart?: (frame: Uint8Array<ArrayBuffer>, result: Uint8Array<ArrayBuffer>) => number;
  /** Opens a bounded raw, zlib or gzip streaming decoder. */
  readonly createDeflateDecoder?: CreateDeflateDecoder;
  /** Opens a bounded decoder for successive gzip members. Older binaries omit this method. */
  readonly createGzipMembersDecoder?: CreateGzipMembersDecoder;
  /** Opens a zlib decoder with a prepared preset dictionary. Older binaries omit this method. */
  readonly createZlibDictionaryDecoder?: CreateZlibDictionaryDecoder;
  /** An additive fixed writer for zlib streams with a preset dictionary. */
  readonly createZlibDictionaryEncoder?: CreateZlibDictionaryEncoder;
  /** Opens a bounded raw, zlib or gzip stored encoder. */
  readonly createDeflateEncoder?: CreateDeflateEncoder;
  /** Opens a bounded raw, zlib or gzip fixed-match encoder. */
  readonly createFixedDeflateEncoder?: CreateDeflateEncoder;
  /** Writes a complete fixed-match stream with a caller-supplied native worker limit. */
  readonly writeFixedDeflateParallel?: DeflateParallelWrite;
  /** Encode a bounded zlib stream with native threads and preset history. */
  readonly writeZlibDictionaryParallel?: ZlibDictionaryParallelWrite;
  /** Advances a CRC-32 register over `bytes`. The register starts at `0xffffffff`; the caller applies the final XOR. */
  readonly crc32?: (bytes: Uint8Array, state?: number) => number;
  /** Opens a CRC-64/XZ check. */
  readonly createCrc64?: () => Crc64Check;
  /** Opens a SHA-256 digest. */
  readonly createSha256?: () => Sha256Digest;
  /** The LZ4 block decoder and XXH32. */
  readonly lz4?: Lz4Kernel;
  /** Opens a bounded native modern LZ4 frame reader, when the artifact exposes it. */
  readonly createLz4FrameDecoder?: CreateLz4FrameDecoder;
  /** Opens an opt-in bounded native legacy frame reader. */
  readonly createLegacyLz4FrameDecoder?: CreateLz4FrameDecoder;
  /** Open a governed reader for modern and skippable members when this backend provides it. */
  readonly createLz4SequenceSession?: CreateLz4SequenceSession;
  /** Opens an independent modern LZ4 frame writer when this backend provides it. */
  readonly createLz4Writer?: CreateLz4Writer;
  /** Opens an opt-in bounded native legacy frame writer. */
  readonly createLegacyLz4Writer?: CreateLegacyLz4Writer;
  /** Opens an independent frame writer with an external preset. Older binary artifacts omit it. */
  readonly createLz4DictionaryWriter?: CreateLz4DictionaryWriter;
  /** Creates an incremental frame writer with scoped native threads. */
  readonly createLz4ThreadedWriter?: CreateLz4ThreadedWriter;
  /** Reads a complete LZ4 frame with native scoped workers if the binding supports it. */
  readonly readLz4FrameParallel?: ReadLz4FrameParallel;
  /** Reads a complete legacy frame with scoped native workers. */
  readonly readLegacyLz4FrameParallel?: ReadLz4FrameParallel;
  /** Writes a complete buffered frame with scoped native workers. */
  readonly writeLz4FrameParallel?: WriteLz4FrameParallel;
  /** Writes a complete legacy frame with scoped native workers. */
  readonly writeLegacyLz4FrameParallel?: WriteLegacyLz4FrameParallel;
  /** The BZip2 block phases. Without it, `createBzipDecoder` runs its TypeScript loops. */
  readonly bzip?: BzipKernel;
  /** Opens a whole-member BZip2 decoder with its own bit cursor. */
  readonly createBzipStreamSession?: CreateBzipStreamSession;
  /** Optional bounded BZh1 member writer. */
  readonly createBzipWriter?: CreateBzipWriter;
  /** Optional incremental writer with bounded native block preparation lanes. */
  readonly createBzipThreadedWriter?: CreateBzipThreadedWriter;
  /** Decodes a buffered BZip2 member with scoped native workers for verification and replay. */
  readonly readBzipParallel?: ReadBzipParallel;
  /** Optional bounded complete-member writer with native block preparation threads. */
  readonly writeBzipParallel?: WriteBzipParallel;
  /** The LZMA symbol loop. Without it, `createLzmaDecoder` runs its TypeScript loop. */
  readonly lzma?: LzmaKernel;
}

/** A complete set of kernels: a {@link Native} value with the TypeScript kernels in place of any missing one. */
export interface KernelsType {
  /** The backend of each kernel, so `plan()` and tests can report which code runs. */
  readonly backends: {
    readonly crc32: NativeBackendType;
    readonly crc64: NativeBackendType;
    readonly sha256: NativeBackendType;
    readonly lz4: NativeBackendType;
    readonly bzip: NativeBackendType;
    readonly lzma: NativeBackendType;
  };
  /** The CRC-32 kernel to use. */
  readonly crc32: (bytes: Uint8Array, state?: number) => number;
  /** Opens a CRC-64/XZ check with the kernel to use. */
  readonly createCrc64: () => Crc64Check;
  /** Opens a SHA-256 digest with the kernel to use. */
  readonly createSha256: () => Sha256Digest;
  /** The LZ4 kernels to use. */
  readonly lz4: Lz4Kernel;
  /** The BZip2 block kernel, or `undefined` for the TypeScript loops in `src/codec/bzip/mod.ts`. */
  readonly bzip: BzipKernel | undefined;
  /** The LZMA kernel, or `undefined` for the TypeScript loop in `src/codec/lzma/mod.ts`. */
  readonly lzma: LzmaKernel | undefined;
}

/** Options for a reader that can use native kernels. */
export interface NativeOptionsType {
  /** Checksum, digest and decoder kernels to use. Default: the TypeScript kernels. */
  readonly native?: Native;
}

export type {
  BzipParallelOptionsType,
  BzipParallelResultType,
  BzipStreamLimitsType,
  BzipStreamSessionType,
} from "./bzip.ts";
export type { SnappyParallelOptionsType, SnappyParallelWriteOptionsType } from "./snappy.ts";
export type { DeflateDecoder, DeflateEncodeLimits, DeflateEncoder, DeflateLimits } from "./deflate.ts";
export type { Lz4DictionaryOfferType } from "./lz4.ts";
