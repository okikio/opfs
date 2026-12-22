/**
 * Checksum and digest kernels in the `opfs` C ABI library, through `Deno.dlopen`, `bun:ffi` or `node:ffi`.
 *
 * FFI is experimental in Bun and in Node.js (`node:ffi`, Stability 1, added in 26.1.0), so treat this path as best
 * effort; the Node-API addon and the Wasm module are the supported native paths. This module never imports a
 * host FFI module. The caller passes the library path and the host's FFI handle:
 *
 * ```ts ignore
 * import { createFfiNative } from "@okikio/opfs/native/ffi";
 *
 * using native = createFfiNative("./libopfs.so", { deno: Deno });           // deno run --allow-ffi
 * // createFfiNative(path, { bun: await import("bun:ffi") });
 * // createFfiNative(path, { node: process.getBuiltinModule("node:ffi") }); // node --allow-ffi under permissions
 * ```
 *
 * Native code has the full access of the process, outside any permission sandbox. Inputs are borrowed only for the
 * call. Disposing closes every open state and the library.
 *
 * @module
 */
import {
  admitBzipParallel,
  admitBzipParallelWrite,
  admitBzipStep,
  admitBzipWorkers,
  bzipParallelReceipt,
  bzipParallelWriteReceipt,
  bzipReceiptBytes,
  bzipStreamOpenError,
  bzipStreamStep,
  type BzipWriterLimitsType,
  bzipWriteStep,
  type CreateBzipStreamSession,
  type CreateBzipThreadedWriter,
  type CreateBzipWriter,
  packBzipLimits,
  packBzipWriterLimits,
  type ReadBzipParallel,
  type WriteBzipParallel,
} from "./bzip.ts";
import { toRequestBytes } from "../bytes.ts";
import { blockError, LZ4_LEGACY_BLOCK_BYTES } from "../codec/lz4/block.ts";
import { toHex } from "./mod.ts";
import {
  admitDeflate,
  admitDeflateEncodeStream,
  admitDeflateStep,
  admitDeflateStream,
  admitDeflateWorkers,
  admitDeflateWrite,
  admitGzipMembersStream,
  admitZlibDictionary,
  admitZlibDictionaryEncodeStream,
  admitZlibDictionaryParallel,
  checkDeflateStatus,
  type CreateDeflateDecoder,
  type CreateDeflateEncoder,
  type CreateGzipMembersDecoder,
  type CreateZlibDictionaryDecoder,
  type CreateZlibDictionaryEncoder,
  type DeflateParallelWrite,
  type DeflateRead,
  deflateStep,
  type DeflateWrite,
  fixedWritten,
  GZIP_MEMBERS,
  type ZlibDictionaryParallelWrite,
} from "./deflate.ts";
import { admitBinHex, binHexEvidence, type BinHexRead } from "./binhex.ts";
import {
  admitLzipBytes,
  admitLzipParallel,
  admitLzipWrite,
  checkLzipLength,
  checkLzipStatus,
  checkLzipWriteStatus,
  checkLzipWritten,
  type LzipMemberRead,
  type LzipMemberWrite,
  type LzipParallelWrite,
} from "./lzip.ts";
import {
  admitSnappyChunk,
  admitSnappyParallel,
  admitSnappyParallelWrite,
  admitSnappyWrite,
  checkSnappyChunk,
  checkSnappyWrite,
  type SnappyChunkRead,
  type SnappyChunkWrite,
  type SnappyParallelRead,
  type SnappyParallelWrite,
} from "./snappy.ts";
import {
  admitXar,
  admitXarBatch,
  admitXarIndex,
  checkXarStatus,
  packXarBatch,
  type XarBatchRead,
  type XarBatchReadAt,
  xarBatchSelections,
  xarFlags,
  type XarIndex,
  xarIndex,
  type XarIndexAt,
  xarIndexSize,
  type XarRead,
  type XarReadAt,
  xarReceiptBytes,
  xarSelection,
  xarSourceAt,
  type XarSourceAtType,
  xarTarget,
} from "./xar.ts";
import { type BunXarCallbacks, type DenoXarCallbacks, type NodeXarLibrary, xarCallbacks } from "./xar-ffi.ts";
import {
  admitLegacyLz4ParallelWriter,
  admitLegacyLz4Writer,
  admitLz4DictionaryWriter,
  admitLz4Frame,
  admitLz4FrameStep,
  admitLz4Grant,
  admitLz4Parallel,
  admitLz4ParallelWriter,
  admitLz4Sequence,
  admitLz4Threads,
  admitLz4Writer,
  bindLz4Dictionary,
  type CreateLegacyLz4Writer,
  type CreateLz4DictionaryWriter,
  type CreateLz4FrameDecoder,
  type CreateLz4SequenceSession,
  type CreateLz4ThreadedWriter,
  type CreateLz4Writer,
  lz4FrameOffer,
  lz4FrameOfferBytes,
  lz4FrameReceiptBytes,
  lz4FrameStep,
  lz4MixedSequenceOfferBytes,
  lz4ParallelFrame,
  lz4ParallelWrite,
  lz4SequenceOffer,
  lz4SequenceOfferBytes,
  lz4WriteReceiptBytes,
  lz4WriteStep,
  type ReadLz4FrameParallel,
  type WriteLegacyLz4FrameParallel,
  type WriteLz4FrameParallel,
} from "./lz4.ts";
import { admitXz, checkXzStatus } from "./xz.ts";
import {
  type BzipKernel,
  type Crc64Check,
  LZ4_STATUS_BASE,
  type Lz4Kernel,
  type LzmaKernel,
  type Native,
  type Sha256Digest,
  type Xxh32Hash,
} from "./types.ts";

/** The protocol version of `crates/ffi` that this adapter speaks. */
export const FFI_ABI_VERSION = 1;

/** The FFI handle of one host. Pass exactly one. */
export type FfiHostType =
  | { readonly deno: DenoXarCallbacks & { dlopen(path: string, symbols: Record<string, unknown>): FfiLibraryType } }
  | {
    readonly bun: BunXarCallbacks & {
      dlopen(path: string, symbols: Record<string, unknown>): FfiLibraryType;
      readonly FFIType: Readonly<Record<string, unknown>>;
    };
  }
  | {
    readonly node: {
      exportArrayBufferView?(bytes: Uint8Array, pointer: bigint, length: number): void;
      dlopen(path: string, definitions: Record<string, unknown>): {
        readonly functions: FfiSymbolsType;
        readonly lib: NodeXarLibrary & { close(): void };
      };
    };
  };

/** A loaded library as Deno and Bun return it. */
export interface FfiLibraryType {
  /** The library's functions. */
  readonly symbols: FfiSymbolsType;
  /** Unloads the library. */
  close(): void;
}

/** The C ABI of `crates/ffi`, protocol version 1, as the host's FFI exposes it. */
export interface FfiSymbolsType {
  /** The protocol version of the library. */
  opfs_abi_version(): number;
  /** Validates one bounded S3 frame. */
  opfs_s3_plan_upload?(frame: Uint8Array, length: number, output: Uint8Array): number;
  opfs_s3_check?(frame: Uint8Array, length: number): number;
  /** Reads an XZ range into caller memory. Zero reports success. */
  opfs_deflate_gzip_members?(): number;
  opfs_zlib_dictionary_open?(
    id: number,
    suffix: Uint8Array,
    length: number,
    source: number,
    output: number,
    blocks: number,
  ): number;
  opfs_deflate_open?(format: number, input: number, output: number, blocks: number): number;
  opfs_zlib_dictionary_write_open?: NonNullable<FfiSymbolsType["opfs_zlib_dictionary_open"]>;
  opfs_deflate_write_open?(format: number, input: number, output: number, blocks: number): number;
  opfs_deflate_fixed_open?(format: number, input: number, output: number, blocks: number): number;
  opfs_deflate_step?(
    handle: number,
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    finalInput: number,
    receipt: Uint8Array,
  ): number;
  opfs_deflate_read?(source: Uint8Array, size: number, format: number, out: Uint8Array, length: number): number;
  opfs_deflate_write?(source: Uint8Array, size: number, format: number, out: Uint8Array, length: number): number;
  opfs_deflate_fixed_write?(source: Uint8Array, size: number, format: number, out: Uint8Array, length: number): number;
  opfs_deflate_fixed_write_parallel?(
    source: Uint8Array,
    size: number,
    format: number,
    out: Uint8Array,
    length: number,
    workers: number,
  ): number;
  opfs_deflate_fixed_dictionary_write_parallel?(
    source: Uint8Array,
    size: number,
    id: number,
    suffix: Uint8Array,
    suffixLength: number,
    out: Uint8Array,
    length: number,
    workers: number,
  ): number;
  opfs_snappy_write_parallel?(
    strategy: number,
    source: Uint8Array,
    size: number,
    out: Uint8Array,
    capacity: number,
    chunks: number,
    workers: number,
  ): number;
  opfs_snappy_read_parallel?(
    source: Uint8Array,
    size: number,
    out: Uint8Array,
    capacity: number,
    chunks: number,
    workers: number,
  ): number;
  opfs_snappy_write_chunk?(
    strategy: number,
    source: Uint8Array,
    size: number,
    out: Uint8Array,
    capacity: number,
  ): number;
  opfs_lzip_member?(source: Uint8Array, size: number, out: Uint8Array, length: number): number;
  opfs_lzip_write_member?(source: Uint8Array, size: number, out: Uint8Array, capacity: number): number;
  opfs_lzip_write_parallel?(
    source: Uint8Array,
    size: number,
    out: Uint8Array,
    capacity: number,
    memberBytes: number,
    workers: number,
  ): number;
  opfs_snappy_chunk?(kind: number, body: Uint8Array, size: number, out: Uint8Array, length: number): number;
  opfs_binhex_read?(
    source: Uint8Array,
    size: number,
    offset: number,
    flags: number,
    out: Uint8Array,
    length: number,
  ): number;
  opfs_xar_batch_at?(
    size: bigint,
    callback: unknown,
    context: null,
    request: Uint8Array,
    requestLength: number,
    flags: number,
    out: Uint8Array,
    capacity: number,
  ): number;
  opfs_xar_index_at?(size: bigint, callback: unknown, context: null, out: Uint8Array, capacity: number): number;
  opfs_xar_read_at?(
    size: bigint,
    callback: unknown,
    context: null,
    path: Uint8Array,
    pathLength: number,
    offset: bigint,
    out: Uint8Array,
    length: number,
    flags: number,
    receipt: Uint8Array,
  ): number;
  opfs_xar_index?(archive: Uint8Array, size: number, out: Uint8Array, capacity: number): number;
  opfs_xar_batch?(
    archive: Uint8Array,
    archiveLength: number,
    request: Uint8Array,
    requestLength: number,
    workers: number,
    flags: number,
    output: Uint8Array,
    capacity: number,
  ): number;
  opfs_xar_read?(
    archive: Uint8Array,
    archiveLength: number,
    path: Uint8Array,
    pathLength: number,
    offset: bigint,
    out: Uint8Array,
    length: number,
    flags: number,
    receipt: Uint8Array,
  ): number;
  opfs_xz_read?(source: Uint8Array, size: number, offset: bigint, out: Uint8Array, length: number): number;
  /** Advances a CRC-32 register over `length` bytes. */
  opfs_crc32(bytes: Uint8Array, length: number, state: number): number;
  /** Opens a CRC-64/XZ state and returns its handle, or 0 when the table is full. */
  opfs_crc64_open(): number;
  /** Opens a SHA-256 state and returns its handle, or 0 when the table is full. */
  opfs_sha256_open(): number;
  /** Adds `length` bytes to a state. A negative result is an error code. */
  opfs_update(handle: number, bytes: Uint8Array, length: number): number;
  /** Starts a new message in a state. */
  opfs_reset(handle: number): number;
  /** Writes the state's result into `out`. */
  opfs_finish(handle: number, out: Uint8Array, capacity: number): number;
  /** Closes a state. A closed or stale handle returns an error code. */
  opfs_close(handle: number): number;
  /** Opens an XXH32 state and returns its handle, or 0 when the table is full. */
  opfs_xxh32_open(): number;
  /** Measures one LZ4 block: its decoded size, or a negative status. */
  opfs_lz4_dictionary?(handle: number, operation: number, input: Uint8Array, length: number): number;
  opfs_lz4_legacy_frame_open?(source: number, output: number, blockBytes: number, blocks: number): number;
  opfs_lz4_legacy_write_open?(source: number, output: number, blocks: number): number;
  opfs_lz4_frame_open?(source: number, output: number, blockBytes: number, blocks: number): number;
  opfs_lz4_frame_step?(
    handle: number,
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    final: number,
    receipt: Uint8Array,
  ): number;
  opfs_lz4_frame_offer?(
    handle: number,
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    final: number,
    grant: number,
    receipt: Uint8Array,
  ): number;
  opfs_lz4_sequence_open?(source: number, output: number, blockBytes: number, blocks: number, frames: number): number;
  opfs_lz4_sequence_offer?(
    handle: number,
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    final: number,
    grant: number,
    receipt: Uint8Array,
  ): number;
  opfs_lz4_mixed_sequence_open?: FfiSymbolsType["opfs_lz4_sequence_open"];
  opfs_lz4_mixed_sequence_offer?: FfiSymbolsType["opfs_lz4_sequence_offer"];
  opfs_lz4_write_dictionary_open?(
    input: number,
    output: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
    id: number,
    preset: Uint8Array,
    length: number,
    workers: number,
  ): number;
  opfs_lz4_write_open?(
    source: number,
    output: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
  ): number;
  opfs_lz4_write_threaded_open?(
    source: number,
    output: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
    workers: number,
  ): number;
  opfs_lz4_write_step?(
    handle: number,
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    final: number,
    receipt: Uint8Array,
  ): number;
  opfs_lz4_frame_write_parallel?(
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
    workers: number,
    receipt: Uint8Array,
  ): number;
  opfs_lz4_frame_write_dictionary_parallel?(
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
    workers: number,
    id: number,
    preset: Uint8Array,
    presetLength: number,
    receipt: Uint8Array,
  ): number;
  opfs_lz4_legacy_frame_read_parallel?: FfiSymbolsType["opfs_lz4_frame_read_parallel"];
  opfs_lz4_legacy_frame_write_parallel?(
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    blocks: number,
    workers: number,
    receipt: Uint8Array,
  ): number;
  opfs_lz4_frame_read_parallel?(
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    blockBytes: number,
    blocks: number,
    workers: number,
    receipt: Uint8Array,
  ): number;
  opfs_lz4_measure(block: Uint8Array, length: number, history: number, maximum: number): number;
  /** Decodes one LZ4 block into `out`. Returns 0 or a negative status. */
  opfs_lz4_decode(
    block: Uint8Array,
    length: number,
    history: Uint8Array,
    historyLength: number,
    out: Uint8Array,
    outLength: number,
  ): number;
  /** Opens a BZip2 block state and returns its handle, or 0. */
  opfs_bzip_read_parallel?(
    source: Uint8Array,
    length: number,
    destination: Uint8Array,
    capacity: number,
    limits: Uint8Array,
    workers: number,
    receipt: Uint8Array,
  ): number;
  opfs_bzip_write_parallel?(
    source: Uint8Array,
    length: number,
    destination: Uint8Array,
    capacity: number,
    limits: Uint8Array,
    workers: number,
    receipt: Uint8Array,
  ): number;
  opfs_bzip_stream_open?(limits: Uint8Array): number;
  opfs_bzip_stream_step?(
    handle: number,
    source: Uint8Array,
    length: number,
    destination: Uint8Array,
    capacity: number,
    final: number,
    receipt: Uint8Array,
  ): number;
  opfs_bzip_write_open?(limits: Uint8Array): number;
  opfs_bzip_write_threaded_open?(limits: Uint8Array, workers: number): number;
  opfs_bzip_write_step?(
    handle: number,
    source: Uint8Array,
    length: number,
    destination: Uint8Array,
    capacity: number,
    final: number,
    receipt: Uint8Array,
  ): number;
  opfs_bzip_open(blockBytes: number): number;
  /** Starts a BZip2 block. Returns 0 or a negative status. */
  opfs_bzip_start(
    handle: number,
    alphabet: Uint8Array,
    alphabetLength: number,
    selectors: Uint8Array,
    selectorsLength: number,
    lengths: Uint8Array,
    lengthsLength: number,
    trees: number,
    origin: number,
  ): number;
  /** Opens an LZMA state and returns its handle, or 0. */
  opfs_lzma_open(dictionary: number): number;
  /** Runs one LZMA operation. Returns its status. */
  opfs_lzma_call(
    handle: number,
    op: number,
    window: Uint8Array,
    windowLength: number,
    out: Uint8Array,
    outLength: number,
    numbers: Uint8Array,
  ): number;
  /** Runs one BZip2 phase. Returns its status. */
  opfs_bzip_run(
    handle: number,
    op: number,
    window: Uint8Array,
    windowLength: number,
    bit: number,
    out: Uint8Array,
    outLength: number,
    numbers: Uint8Array,
  ): number;
}

/** Kernels in one loaded C ABI library. Dispose it to close its states and the library. */
export interface FfiNative extends Native, Disposable {
  /** Where the kernels run. */
  readonly backend: "ffi";
  /** Validates a versioned S3 metadata frame and returns the admitted byte count or a negative status. */
  readonly checkS3: (frame: Uint8Array) => number;
  /** Reads a verified buffered BinHex fork range. */
  readonly readBinHex: BinHexRead;
  /** Reads a buffered XAR member range. Open the library with the XAR option. */
  readonly readXar: XarRead;
  /** Read an ordered batch through the opt-in native symbol. */
  readonly readXarBatch: XarBatchRead;
  /** Read an ordered batch through one synchronous positional source. */
  readonly readXarBatchAt: XarBatchReadAt;
  /** Inspect a verified buffered XAR TOC. Open the library with the XAR index option. */
  readonly indexXar: XarIndex;
  /** Inspect an archive using a synchronous positional source. Enable xarAt at load time. */
  readonly indexXarAt: XarIndexAt;
  /** Read verified member bytes using a synchronous positional source. */
  readonly readXarAt: XarReadAt;
  /** Reads one exact, buffered raw DEFLATE, zlib or gzip stream. */
  readonly readDeflate: DeflateRead;
  /** Writes one bounded DEFLATE stream using stored blocks. */
  readonly writeDeflate: DeflateWrite;
  /** Writes one bounded DEFLATE stream using fixed matches with stored fallback. */
  readonly writeFixedDeflate: DeflateWrite;
  /** Reads a verified, buffered range. Open the library with the XZ option. */
  readonly readXz: (source: Uint8Array, offset: number, length: number) => Uint8Array<ArrayBuffer>;
  /** Advances a CRC-32 register over `bytes`, as `crc32` in `src/hash.ts` does. */
  readonly crc32: (bytes: Uint8Array, state?: number) => number;
  /** Opens a CRC-64/XZ check. */
  readonly createCrc64: () => Crc64Check;
  /** Opens a SHA-256 digest. */
  readonly createSha256: () => Sha256Digest;
  /** The LZ4 block decoder and XXH32. */
  readonly lz4: Lz4Kernel;
  /** The BZip2 block phases. */
  readonly bzip: BzipKernel;
  /** The LZMA symbol loop. */
  readonly lzma: LzmaKernel;
}

/** The symbol table in one host's notation: parameter types, then the result type. */
function definitions(
  types: { pointer: unknown; address: unknown; size: unknown; u64: unknown; u32: unknown; i32: unknown },
  shape: (parameters: unknown[], result: unknown) => unknown,
  options: {
    readonly xz?: boolean;
    readonly s3?: boolean;
    readonly s3Multipart?: boolean;
    readonly binhex?: boolean;
    readonly lzip?: boolean;
    readonly lzipWrite?: boolean;
    readonly lzipWriteParallel?: boolean;
    readonly snappy?: boolean;
    readonly snappyWrite?: boolean;
    readonly snappyParallel?: boolean;
    readonly snappyWriteParallel?: boolean;
    readonly xar?: boolean;
    readonly xarIndex?: boolean;
    readonly xarAt?: boolean;
    readonly xarBatchAt?: boolean;
    readonly xarBatch?: boolean;
    readonly deflate?: boolean;
    readonly deflateWrite?: boolean;
    readonly deflateStreaming?: boolean;
    readonly lz4Frame?: boolean;
    readonly lz4FrameAdmission?: boolean;
    readonly lz4Legacy?: boolean;
    readonly lz4LegacyParallel?: boolean;
    readonly lz4Dictionary?: boolean;
    readonly lz4FrameParallel?: boolean;
    readonly lz4WriteParallel?: boolean;
    readonly lz4WriteDictionaryParallel?: boolean;
    readonly lz4Sequence?: boolean;
    /** Load the optional whole-member BZip2 symbols. */
    readonly bzipStream?: boolean;
    /** Load the optional bounded BZh1 member writer. */
    readonly bzipWrite?: boolean;
    /** Load the optional incremental writer with native threads. */
    readonly bzipWriteThreaded?: boolean;
    /** Load the bounded native buffered BZip2 reader. */
    readonly bzipParallel?: boolean;
    /** Load the bounded, native-threaded BZh1 writer. */
    readonly bzipWriteParallel?: boolean;
    /** Load the mixed sequence entry points with the extended receipt. */
    readonly lz4MixedSequence?: boolean;
    readonly lz4Write?: boolean;
    readonly lz4WriteDictionary?: boolean;
    readonly lz4WriteThreaded?: boolean;
    readonly deflateGzipMembers?: boolean;
    readonly zlibDictionary?: boolean;
    readonly zlibDictionaryWrite?: boolean;
    readonly zlibDictionaryParallel?: boolean;
    readonly deflateWriteStreaming?: boolean;
    readonly deflateWriteFixed?: boolean;
    readonly deflateWriteFixedParallel?: boolean;
  },
) {
  const { pointer, address, size, u64, u32, i32 } = types;
  return {
    opfs_abi_version: shape([], u32),
    ...(options.zlibDictionary ? { opfs_zlib_dictionary_open: shape([u32, pointer, u32, u32, u32, u32], u32) } : {}),
    ...(options.zlibDictionaryWrite
      ? { opfs_zlib_dictionary_write_open: shape([u32, pointer, u32, u32, u32, u32], u32) }
      : {}),
    ...(options.deflateGzipMembers ? { opfs_deflate_gzip_members: shape([], u32) } : {}),
    ...(options.deflateStreaming || options.deflateGzipMembers
      ? { opfs_deflate_open: shape([u32, u32, u32, u32], u32) }
      : {}),
    ...(options.deflateWriteStreaming ? { opfs_deflate_write_open: shape([u32, u32, u32, u32], u32) } : {}),
    ...(options.deflateWriteFixed
      ? {
        opfs_deflate_fixed_open: shape([u32, u32, u32, u32], u32),
        opfs_deflate_fixed_write: shape([pointer, size, u32, pointer, u32], i32),
      }
      : {}),
    ...(options.zlibDictionaryParallel
      ? {
        opfs_deflate_fixed_dictionary_write_parallel: shape([pointer, size, u32, pointer, u32, pointer, u32, u32], i32),
      }
      : {}),
    ...(options.deflateWriteFixedParallel
      ? { opfs_deflate_fixed_write_parallel: shape([pointer, size, u32, pointer, u32, u32], i32) }
      : {}),
    ...(options.deflateStreaming || options.deflateGzipMembers || options.zlibDictionary ||
        options.zlibDictionaryWrite ||
        options.deflateWriteStreaming || options.deflateWriteFixed
      ? { opfs_deflate_step: shape([u32, pointer, u32, pointer, u32, u32, pointer], i32) }
      : {}),
    ...(options.deflate ? { opfs_deflate_read: shape([pointer, size, u32, pointer, u32], i32) } : {}),
    ...(options.deflateWrite ? { opfs_deflate_write: shape([pointer, size, u32, pointer, u32], i32) } : {}),
    ...(options.snappyWriteParallel
      ? { opfs_snappy_write_parallel: shape([u32, pointer, size, pointer, u32, u32, u32], i32) }
      : {}),
    ...(options.snappyParallel
      ? { opfs_snappy_read_parallel: shape([pointer, size, pointer, u32, u32, u32], i32) }
      : {}),
    ...(options.snappyWrite ? { opfs_snappy_write_chunk: shape([u32, pointer, size, pointer, u32], i32) } : {}),
    ...(options.snappy ? { opfs_snappy_chunk: shape([u32, pointer, size, pointer, u32], i32) } : {}),
    ...(options.lzip ? { opfs_lzip_member: shape([pointer, size, pointer, u32], i32) } : {}),
    ...(options.lzipWrite ? { opfs_lzip_write_member: shape([pointer, size, pointer, u32], i32) } : {}),
    ...(options.lzipWriteParallel
      ? { opfs_lzip_write_parallel: shape([pointer, size, pointer, u32, u32, u32], i32) }
      : {}),
    ...(options.binhex ? { opfs_binhex_read: shape([pointer, size, u32, u32, pointer, u32], i32) } : {}),
    ...(options.xarBatch
      ? { opfs_xar_batch: shape([pointer, size, pointer, size, u32, u32, pointer, size], i32) }
      : {}),
    ...(options.xarBatchAt
      ? { opfs_xar_batch_at: shape([u64, address, address, pointer, size, u32, pointer, size], i32) }
      : {}),
    ...(options.xarAt
      ? {
        opfs_xar_index_at: shape([u64, address, address, pointer, size], i32),
        opfs_xar_read_at: shape([u64, address, address, pointer, size, u64, pointer, size, u32, pointer], i32),
      }
      : {}),
    ...(options.xarIndex ? { opfs_xar_index: shape([pointer, size, pointer, size], i32) } : {}),
    ...(options.xar
      ? { opfs_xar_read: shape([pointer, size, pointer, size, u64, pointer, size, u32, pointer], i32) }
      : {}),
    ...(options.xz ? { opfs_xz_read: shape([pointer, size, u64, pointer, size], i32) } : {}),
    ...(options.s3Multipart ? { opfs_s3_plan_upload: shape([pointer, size, pointer], i32) } : {}),
    ...(options.s3 ? { opfs_s3_check: shape([pointer, size], i32) } : {}),
    opfs_crc32: shape([pointer, size, u32], u32),
    opfs_crc64_open: shape([], u32),
    opfs_sha256_open: shape([], u32),
    opfs_update: shape([u32, pointer, size], i32),
    opfs_reset: shape([u32], i32),
    opfs_finish: shape([u32, pointer, size], i32),
    opfs_close: shape([u32], i32),
    opfs_xxh32_open: shape([], u32),
    ...(options.lz4Frame || options.lz4FrameAdmission
      ? {
        opfs_lz4_frame_open: shape([u32, u32, u32, u32], u32),
      }
      : {}),
    ...(options.lz4Legacy
      ? {
        opfs_lz4_legacy_frame_open: shape([u32, u32, u32, u32], u32),
        opfs_lz4_legacy_write_open: shape([u32, u32, u32], u32),
      }
      : {}),
    ...(options.lz4Frame || options.lz4FrameAdmission || options.lz4Legacy
      ? { opfs_lz4_frame_step: shape([u32, pointer, u32, pointer, u32, u32, pointer], i32) }
      : {}),
    ...(options.lz4Dictionary ? { opfs_lz4_dictionary: shape([u32, u32, pointer, u32], i32) } : {}),
    ...(options.lz4FrameAdmission || options.lz4Legacy
      ? { opfs_lz4_frame_offer: shape([u32, pointer, u32, pointer, u32, u32, u32, pointer], i32) }
      : {}),
    ...(options.lz4Sequence
      ? {
        opfs_lz4_sequence_open: shape([u32, u32, u32, u32, u32], u32),
        opfs_lz4_sequence_offer: shape([u32, pointer, u32, pointer, u32, u32, u32, pointer], i32),
      }
      : {}),
    ...(options.lz4MixedSequence
      ? {
        opfs_lz4_mixed_sequence_open: shape([u32, u32, u32, u32, u32], u32),
        opfs_lz4_mixed_sequence_offer: shape([u32, pointer, u32, pointer, u32, u32, u32, pointer], i32),
      }
      : {}),
    ...(options.lz4Write ? { opfs_lz4_write_open: shape([u32, u32, u32, u32, u32, u32], u32) } : {}),
    ...(options.lz4WriteDictionary
      ? { opfs_lz4_write_dictionary_open: shape([u32, u32, u32, u32, u32, u32, u32, pointer, u32, u32], u32) }
      : {}),
    ...(options.lz4WriteThreaded
      ? { opfs_lz4_write_threaded_open: shape([u32, u32, u32, u32, u32, u32, u32], u32) }
      : {}),
    ...(options.lz4Write || options.lz4WriteDictionary || options.lz4WriteThreaded || options.lz4Legacy
      ? { opfs_lz4_write_step: shape([u32, pointer, u32, pointer, u32, u32, pointer], i32) }
      : {}),
    ...(options.lz4LegacyParallel
      ? {
        opfs_lz4_legacy_frame_read_parallel: shape([pointer, u32, pointer, u32, u32, u32, u32, pointer], i32),
        opfs_lz4_legacy_frame_write_parallel: shape([pointer, u32, pointer, u32, u32, u32, pointer], i32),
      }
      : {}),
    ...(options.lz4FrameParallel
      ? { opfs_lz4_frame_read_parallel: shape([pointer, u32, pointer, u32, u32, u32, u32, pointer], i32) }
      : {}),
    ...(options.lz4WriteParallel || options.lz4WriteDictionaryParallel
      ? { opfs_lz4_frame_write_parallel: shape([pointer, u32, pointer, u32, u32, u32, u32, u32, u32, pointer], i32) }
      : {}),
    ...(options.lz4WriteDictionaryParallel
      ? {
        opfs_lz4_frame_write_dictionary_parallel: shape(
          [pointer, u32, pointer, u32, u32, u32, u32, u32, u32, u32, pointer, u32, pointer],
          i32,
        ),
      }
      : {}),
    opfs_lz4_measure: shape([pointer, size, size, size], i32),
    opfs_lz4_decode: shape([pointer, size, pointer, size, pointer, size], i32),
    ...(options.bzipStream
      ? {
        opfs_bzip_stream_open: shape([pointer], u32),
        opfs_bzip_stream_step: shape([u32, pointer, u32, pointer, u32, u32, pointer], i32),
      }
      : {}),
    ...(options.bzipWrite ? { opfs_bzip_write_open: shape([pointer], u32) } : {}),
    ...(options.bzipWriteThreaded ? { opfs_bzip_write_threaded_open: shape([pointer, u32], u32) } : {}),
    ...(options.bzipWrite || options.bzipWriteThreaded
      ? { opfs_bzip_write_step: shape([u32, pointer, u32, pointer, u32, u32, pointer], i32) }
      : {}),
    ...(options.bzipParallel
      ? {
        opfs_bzip_read_parallel: shape([pointer, u32, pointer, u32, pointer, u32, pointer], i32),
      }
      : {}),
    ...(options.bzipWriteParallel
      ? {
        opfs_bzip_write_parallel: shape([pointer, u32, pointer, u32, pointer, u32, pointer], i32),
      }
      : {}),
    opfs_bzip_open: shape([u32], u32),
    opfs_bzip_start: shape([u32, pointer, size, pointer, size, pointer, size, u32, u32], i32),
    opfs_bzip_run: shape([u32, u32, pointer, size, u32, pointer, size, pointer], i32),
    opfs_lzma_open: shape([u32], u32),
    opfs_lzma_call: shape([u32, u32, pointer, size, pointer, size, pointer], i32),
  };
}

/**
 * Opens the library at `path` with the host's FFI. Throws when the protocol differs.
 * Options such as `xz`, `deflate` and `deflateWriteFixedParallel` require their symbols at load time.
 * Use `lz4FrameAdmission` for a decoder whose caller reserves each block before it expands.
 * Add `lz4Dictionary` to enable external dictionary lookup for governed frame or sequence readers.
 * Use `lz4FrameParallel` or `lz4WriteParallel` for complete-frame reads or writes with scoped native workers.
 * Use `lz4WriteThreaded` to select the incremental native threaded writer.
 * Use `lz4WriteDictionary` to open preset writers, including threaded preset writers on a thread-enabled build.
 * `lz4Frame` also works with libraries that only expose the original frame reader.
 */
export function createFfiNative(
  path: string,
  host: FfiHostType,
  options: {
    readonly xz?: boolean;
    readonly s3?: boolean;
    readonly s3Multipart?: boolean;
    readonly binhex?: boolean;
    /** Require the buffered Lzip member symbol. */
    readonly lzip?: boolean;
    /** Require the buffered Lzip writer symbol. */
    readonly lzipWrite?: boolean;
    /** Require the native threaded Lzip archive writer symbol. */
    readonly lzipWriteParallel?: boolean;
    readonly snappy?: boolean;
    readonly snappyWrite?: boolean;
    readonly snappyParallel?: boolean;
    readonly snappyWriteParallel?: boolean;
    readonly xar?: boolean;
    readonly xarIndex?: boolean;
    readonly xarAt?: boolean;
    readonly xarBatchAt?: boolean;
    readonly xarBatch?: boolean;
    readonly deflate?: boolean;
    readonly deflateWrite?: boolean;
    readonly deflateStreaming?: boolean;
    readonly lz4Frame?: boolean;
    readonly lz4FrameAdmission?: boolean;
    readonly lz4Legacy?: boolean;
    readonly lz4LegacyParallel?: boolean;
    readonly lz4Dictionary?: boolean;
    readonly lz4FrameParallel?: boolean;
    readonly lz4WriteParallel?: boolean;
    readonly lz4WriteDictionaryParallel?: boolean;
    readonly lz4Sequence?: boolean;
    /** Load the optional whole-member BZip2 symbols. */
    readonly bzipStream?: boolean;
    /** Load the optional bounded BZh1 member writer. */
    readonly bzipWrite?: boolean;
    /** Load the optional incremental writer with native threads. */
    readonly bzipWriteThreaded?: boolean;
    /** Load the bounded native buffered BZip2 reader. */
    readonly bzipParallel?: boolean;
    /** Load the bounded, native-threaded BZh1 writer. */
    readonly bzipWriteParallel?: boolean;
    /** Load the mixed sequence entry points with the extended receipt. */
    readonly lz4MixedSequence?: boolean;
    readonly lz4Write?: boolean;
    readonly lz4WriteDictionary?: boolean;
    readonly lz4WriteThreaded?: boolean;
    readonly deflateGzipMembers?: boolean;
    readonly zlibDictionary?: boolean;
    readonly zlibDictionaryWrite?: boolean;
    readonly zlibDictionaryParallel?: boolean;
    readonly deflateWriteStreaming?: boolean;
    readonly deflateWriteFixed?: boolean;
    readonly deflateWriteFixedParallel?: boolean;
  } = {},
): FfiNative {
  let symbols: FfiSymbolsType;
  let close: () => void;
  let nodeLibrary: NodeXarLibrary | undefined;
  if ("deno" in host) {
    const library = host.deno.dlopen(
      path,
      definitions(
        { pointer: "buffer", address: "pointer", size: "usize", u64: "u64", u32: "u32", i32: "i32" },
        (parameters, result) => ({ parameters, result }),
        options,
      ),
    );
    ({ symbols } = library);
    close = () => library.close();
  } else if ("bun" in host) {
    const { FFIType } = host.bun;
    const library = host.bun.dlopen(
      path,
      definitions(
        {
          pointer: FFIType.ptr,
          address: FFIType.ptr,
          size: FFIType.u64,
          u64: FFIType.u64,
          u32: FFIType.u32,
          i32: FFIType.i32,
        },
        (args, returns) => ({ args, returns }),
        options,
      ),
    );
    ({ symbols } = library);
    close = () => library.close();
  } else {
    const library = host.node.dlopen(
      path,
      definitions(
        { pointer: "buffer", address: "pointer", size: "uint64", u64: "uint64", u32: "uint32", i32: "int32" },
        (parameters, result) => ({ arguments: parameters, return: result }),
        options,
      ),
    );
    symbols = library.functions;
    nodeLibrary = library.lib;
    close = () => library.lib.close();
  }
  const version = symbols.opfs_abi_version();
  if (version !== FFI_ABI_VERSION) {
    close();
    throw new TypeError(`The library speaks protocol ${version}; this adapter needs ${FFI_ABI_VERSION}.`);
  }

  const open = new Set<number>();
  let disposed = false;
  const collected = new FinalizationRegistry<number>((handle) => {
    if (!disposed && open.delete(handle)) symbols.opfs_close(handle);
  });
  const live = () => {
    if (disposed) throw new TypeError("The FFI kernels were disposed.");
  };
  const positional = options.xarAt || options.xarBatchAt ? xarCallbacks(host, nodeLibrary) : undefined;
  let activePositional = 0;

  /** Keep native callbacks live through the last synchronous read. */
  function withXarSource<T>(
    source: XarSourceAtType,
    use: (size: bigint, pointer: unknown, result: (status: number) => number) => T,
  ): T {
    live();
    if (!positional) throw new TypeError("XAR positional FFI callbacks are unavailable on this library or host.");
    const { size, read } = xarSourceAt(source);
    // Source property access can reenter the facade before a callback is registered.
    live();
    let failure: { readonly reason: unknown } | undefined;
    activePositional++;
    try {
      const callback = positional.register((_context, offset, destination, length) => {
        try {
          positional.write(destination, read(Number(offset), length));
          return length;
        } catch (reason) {
          failure = { reason };
          return -1;
        }
      });
      try {
        return use(BigInt(size), callback.pointer, (status) => {
          if (failure) throw failure.reason;
          return status;
        });
      } finally {
        callback.close();
      }
    } finally {
      activePositional--;
    }
  }

  const status = (code: number) => {
    if (code <= LZ4_STATUS_BASE - 1) throw blockError(LZ4_STATUS_BASE - code);
    if (code === -1) throw new TypeError("The kernel state is closed.");
    if (code === -3) throw new Error("The native kernel panicked.");
    if (code < 0) throw new TypeError("The native kernel refused a range.");
    return code;
  };
  const state = (handle: number, size: number) => {
    if (handle === 0) throw new RangeError("The library has too many open states.");
    open.add(handle);
    let closed = false;
    const alive = () => {
      live();
      if (closed) throw new TypeError("The kernel state is closed.");
    };
    const shut = () => {
      if (closed || disposed) return;
      closed = true;
      if (open.delete(handle)) symbols.opfs_close(handle);
    };
    return {
      reset: () => {
        alive();
        status(symbols.opfs_reset(handle));
      },
      update: (bytes: Uint8Array) => {
        alive();
        status(symbols.opfs_update(handle, bytes, bytes.length));
      },
      finish: () => {
        alive();
        const out = new Uint8Array(size);
        status(symbols.opfs_finish(handle, out, size));
        return out;
      },
      shut,
    };
  };

  const bindDeflate = (
    open: NonNullable<FfiSymbolsType["opfs_deflate_open"]>,
    runDeflate: NonNullable<FfiSymbolsType["opfs_deflate_step"]>,
    args: ReturnType<typeof admitDeflateStream>,
  ): ReturnType<CreateDeflateDecoder> => {
    live();
    const handle = open(...args);
    const { shut } = state(handle, 0);
    let closed = false;
    const stream = {
      step(input: Uint8Array, capacity: number, finalInput = false) {
        live();
        if (closed) throw new TypeError("The DEFLATE stream is closed.");
        const bytes = admitDeflateStep(input, capacity, finalInput);
        const target = new Uint8Array(capacity);
        const receipt = new Uint8Array(8);
        const status = runDeflate(
          handle,
          toRequestBytes(bytes),
          bytes.length,
          target,
          capacity,
          Number(finalInput),
          receipt,
        );
        if (status < 0) checkDeflateStatus(status);
        const view = new DataView(receipt.buffer);
        const read = view.getUint32(0, true);
        const written = view.getUint32(4, true);
        const name = deflateStep(status, read, written, bytes.length, capacity);
        return { read, bytes: written === capacity ? target : target.slice(0, written), status: name };
      },
      [Symbol.dispose]() {
        closed = true;
        collected.unregister(stream);
        shut();
      },
    };
    collected.register(stream, handle, stream);
    return stream;
  };

  const openDeflate = symbols.opfs_deflate_open;
  const writeDeflate = symbols.opfs_deflate_write_open;
  const openFixed = symbols.opfs_deflate_fixed_open;
  const runDeflate = symbols.opfs_deflate_step;
  const createDeflateDecoder: CreateDeflateDecoder | undefined = openDeflate && runDeflate &&
    ((format, limits) => bindDeflate(openDeflate, runDeflate, admitDeflateStream(format, limits)));
  const createGzipMembersDecoder: CreateGzipMembersDecoder | undefined =
    openDeflate && runDeflate && symbols.opfs_deflate_gzip_members?.() === GZIP_MEMBERS
      ? (limits) => bindDeflate(openDeflate, runDeflate, admitGzipMembersStream(limits))
      : undefined;
  const openZlibDictionary = symbols.opfs_zlib_dictionary_open;
  const createZlibDictionaryDecoder: CreateZlibDictionaryDecoder | undefined = openZlibDictionary && runDeflate &&
    ((dictionary, limits) => {
      const { id, suffix } = admitZlibDictionary(dictionary);
      return bindDeflate(
        (_mode, input, output, blocks) =>
          openZlibDictionary(id, toRequestBytes(suffix), suffix.length, input, output, blocks),
        runDeflate,
        admitDeflateStream("deflate", limits),
      );
    });
  const writeZlibDictionary = symbols.opfs_zlib_dictionary_write_open;
  const createZlibDictionaryEncoder: CreateZlibDictionaryEncoder | undefined = writeZlibDictionary && runDeflate &&
    ((dictionary, limits) => {
      const { id, suffix } = admitZlibDictionary(dictionary);
      return bindDeflate(
        (_mode, input, output, blocks) =>
          writeZlibDictionary(id, toRequestBytes(suffix), suffix.length, input, output, blocks),
        runDeflate,
        admitZlibDictionaryEncodeStream(suffix.length, limits),
      );
    });
  const createDeflateEncoder: CreateDeflateEncoder | undefined = writeDeflate && runDeflate &&
    ((format, limits) => bindDeflate(writeDeflate, runDeflate, admitDeflateEncodeStream(format, limits)));

  const createFixedDeflateEncoder: CreateDeflateEncoder | undefined = openFixed && runDeflate &&
    ((format, limits) => bindDeflate(openFixed, runDeflate, admitDeflateEncodeStream(format, limits, true)));

  const parallel = symbols.opfs_deflate_fixed_write_parallel;
  const writeFixedDeflateParallel: DeflateParallelWrite | undefined = parallel &&
    ((source, format, workers, maxOutputBytes) => {
      live();
      admitDeflateWorkers(workers);
      const { bytes, mode, length } = admitDeflateWrite(source, format, maxOutputBytes, true);
      const output = new Uint8Array(length);
      const written = fixedWritten(
        parallel(toRequestBytes(bytes), bytes.length, mode, output, length, workers),
        length,
      );
      return written === length ? output : output.slice(0, written);
    });

  const parallelDictionary = symbols.opfs_deflate_fixed_dictionary_write_parallel;
  const writeZlibDictionaryParallel: ZlibDictionaryParallelWrite | undefined = parallelDictionary &&
    ((source, dictionary, workers, maxOutputBytes) => {
      live();
      const { bytes, id, history, length } = admitZlibDictionaryParallel(source, dictionary, workers, maxOutputBytes);
      const output = new Uint8Array(length);
      const written = fixedWritten(
        parallelDictionary(toRequestBytes(bytes), bytes.length, id, history, history.length, output, length, workers),
        length,
      );
      return written === length ? output : output.slice(0, written);
    });

  const bindBufferedLz4Reader = (
    readFrame: NonNullable<FfiSymbolsType["opfs_lz4_frame_read_parallel"]>,
    legacy: boolean,
  ): ReadLz4FrameParallel =>
  (source, limit, options) => {
    live();
    const { bytes, capacity, blockBytes, blocks, workers } = admitLz4Parallel(
      source,
      limit,
      options,
      legacy ? LZ4_LEGACY_BLOCK_BYTES : undefined,
    );
    const target = new Uint8Array(capacity);
    const receipt = new Uint8Array(lz4FrameReceiptBytes);
    const code = readFrame(toRequestBytes(bytes), bytes.length, target, capacity, blockBytes, blocks, workers, receipt);
    return lz4ParallelFrame(
      code,
      receipt,
      bytes.length,
      capacity,
      (written) => written === capacity ? target : target.slice(0, written),
      legacy,
    );
  };
  const readFrame = symbols.opfs_lz4_frame_read_parallel;
  const readLegacyFrame = symbols.opfs_lz4_legacy_frame_read_parallel;
  const readLz4FrameParallel = readFrame && bindBufferedLz4Reader(readFrame, false);
  const readLegacyLz4FrameParallel = readLegacyFrame && bindBufferedLz4Reader(readLegacyFrame, true);
  const writeLegacyFrame = symbols.opfs_lz4_legacy_frame_write_parallel;
  const writeLegacyLz4FrameParallel: WriteLegacyLz4FrameParallel | undefined = writeLegacyFrame &&
    ((source, limit, options) => {
      live();
      const { bytes, capacity, maxBlocks, blocks, workers } = admitLegacyLz4ParallelWriter(source, limit, options);
      const target = new Uint8Array(capacity);
      const receipt = new Uint8Array(lz4WriteReceiptBytes);
      const code = writeLegacyFrame(toRequestBytes(bytes), bytes.length, target, capacity, maxBlocks, workers, receipt);
      return lz4ParallelWrite(
        code,
        receipt,
        bytes.length,
        capacity,
        blocks,
        (written) => written === capacity ? target : target.slice(0, written),
        true,
      );
    });

  const writeFrame = symbols.opfs_lz4_frame_write_parallel;
  const writeDictionaryFrame = symbols.opfs_lz4_frame_write_dictionary_parallel;
  const writeLz4FrameParallel: WriteLz4FrameParallel | undefined = writeFrame && ((source, limit, options) => {
    live();
    const { bytes, capacity, blockBytes, maxBlocks, blocks, flags, size, workers, preset } = admitLz4ParallelWriter(
      source,
      limit,
      options,
    );
    if (preset && !writeDictionaryFrame) {
      throw new TypeError("The native LZ4 buffered writer does not support presets.");
    }
    const target = new Uint8Array(capacity);
    const receipt = new Uint8Array(lz4WriteReceiptBytes);
    const arguments_ = [
      toRequestBytes(bytes),
      bytes.length,
      target,
      capacity,
      blockBytes,
      maxBlocks,
      flags,
      size,
      workers,
    ] as const;
    const history = preset && toRequestBytes(preset.bytes);
    const code = preset && history && writeDictionaryFrame
      ? writeDictionaryFrame(...arguments_, preset.id, history, history.length, receipt)
      : writeFrame(...arguments_, receipt);
    return lz4ParallelWrite(
      code,
      receipt,
      bytes.length,
      capacity,
      blocks,
      (written) => written === capacity ? target : target.slice(0, written),
    );
  });

  const dictionaryControl = symbols.opfs_lz4_dictionary;
  const dictionaryFor = dictionaryControl &&
    ((handle: number) =>
      bindLz4Dictionary((op, bytes) =>
        dictionaryControl(handle, op, bytes ? toRequestBytes(bytes) : new Uint8Array(), bytes?.length ?? 0)
      ));
  const openFrame = symbols.opfs_lz4_frame_open;
  const openLegacyFrame = symbols.opfs_lz4_legacy_frame_open;
  const stepFrame = symbols.opfs_lz4_frame_step;
  const offerFrame = symbols.opfs_lz4_frame_offer;
  const bindLz4Frame = (handle: number, step: NonNullable<typeof stepFrame>, legacy: boolean) => {
    const { shut } = state(handle, 0);
    let closed = false;
    const frame = {
      ...(!legacy && dictionaryFor ? { dictionary: dictionaryFor(handle) } : {}),
      step(input: Uint8Array, capacity: number, final = false) {
        live();
        if (closed) throw new TypeError("The LZ4 frame is closed.");
        const bytes = admitLz4FrameStep(input, capacity, final);
        const target = new Uint8Array(capacity);
        const receipt = new Uint8Array(lz4FrameReceiptBytes);
        const code = step(handle, toRequestBytes(bytes), bytes.length, target, capacity, Number(final), receipt);
        return lz4FrameStep(
          code,
          receipt,
          bytes.length,
          capacity,
          (length) => length === capacity ? target : target.slice(0, length),
          legacy,
        );
      },
      ...(offerFrame
        ? {
          offer(input: Uint8Array, capacity: number, final: boolean, grant?: number) {
            live();
            if (closed) throw new TypeError("The LZ4 frame is closed.");
            const bytes = admitLz4FrameStep(input, capacity, final);
            const admitted = admitLz4Grant(grant, legacy ? LZ4_LEGACY_BLOCK_BYTES : undefined);
            const target = new Uint8Array(capacity);
            const receipt = new Uint8Array(lz4FrameOfferBytes);
            const code = offerFrame(
              handle,
              toRequestBytes(bytes),
              bytes.length,
              target,
              capacity,
              Number(final),
              admitted,
              receipt,
            );
            return lz4FrameOffer(
              code,
              receipt,
              bytes.length,
              capacity,
              (length) => length === capacity ? target : target.slice(0, length),
              legacy,
            );
          },
        }
        : {}),
      [Symbol.dispose]() {
        closed = true;
        collected.unregister(frame);
        shut();
      },
    };
    collected.register(frame, handle, frame);
    return frame;
  };
  const createLz4FrameDecoder: CreateLz4FrameDecoder | undefined = openFrame && stepFrame && ((limits) => {
    live();
    return bindLz4Frame(openFrame(...admitLz4Frame(limits)) >>> 0, stepFrame, false);
  });
  const createLegacyLz4FrameDecoder: CreateLz4FrameDecoder | undefined = openLegacyFrame && stepFrame && offerFrame &&
    ((limits) => {
      live();
      const handle = openLegacyFrame(...admitLz4Frame(limits, LZ4_LEGACY_BLOCK_BYTES)) >>> 0;
      return bindLz4Frame(handle, stepFrame, true);
    });

  const openSequence = symbols.opfs_lz4_sequence_open;
  const offerSequence = symbols.opfs_lz4_sequence_offer;
  const openMixedSequence = symbols.opfs_lz4_mixed_sequence_open;
  const offerMixedSequence = symbols.opfs_lz4_mixed_sequence_offer;
  const createLz4SequenceSession: CreateLz4SequenceSession | undefined =
    ((openSequence && offerSequence) || (openMixedSequence && offerMixedSequence)) && ((limits) => {
      const mixed = limits?.allowLegacy === true;
      const open = mixed ? openMixedSequence : openSequence;
      const offer = mixed ? offerMixedSequence : offerSequence;
      if (!open || !offer) throw new TypeError("The backend does not support the requested LZ4 sequence profile.");
      const receiptBytes = mixed ? lz4MixedSequenceOfferBytes : lz4SequenceOfferBytes;
      live();
      const handle = open(...admitLz4Sequence(limits));
      const { shut } = state(handle, 0);
      let closed = false;
      const sequence: ReturnType<CreateLz4SequenceSession> = {
        ...(dictionaryFor ? { dictionary: dictionaryFor(handle) } : {}),
        offer(input, capacity, final, grant) {
          live();
          if (closed) throw new TypeError("The LZ4 sequence is closed.");
          const bytes = admitLz4FrameStep(input, capacity, final);
          const admitted = admitLz4Grant(grant, mixed ? LZ4_LEGACY_BLOCK_BYTES : undefined);
          const output = new Uint8Array(capacity);
          const receipt = new Uint8Array(receiptBytes);
          const code = offer(
            handle,
            toRequestBytes(bytes),
            bytes.length,
            output,
            capacity,
            Number(final),
            admitted,
            receipt,
          );
          return lz4SequenceOffer(
            code,
            receipt,
            bytes.length,
            capacity,
            (written) => written === capacity ? output : output.slice(0, written),
            mixed,
          );
        },
        [Symbol.dispose]() {
          closed = true;
          collected.unregister(sequence);
          shut();
        },
      };
      collected.register(sequence, handle, sequence);
      return sequence;
    });

  const readBzip = symbols.opfs_bzip_read_parallel;
  const readBzipParallel: ReadBzipParallel | undefined = readBzip && ((input, capacity, options) => {
    live();
    const request = admitBzipParallel(input, capacity, options);
    const bytes = toRequestBytes(request.bytes);
    const target = new Uint8Array(capacity);
    const receipt = new Uint8Array(bzipReceiptBytes);
    const code = readBzip(bytes, bytes.length, target, capacity, request.packed, request.workers, receipt);
    return bzipParallelReceipt(
      code,
      receipt,
      request,
      (written) => written === capacity ? target : target.slice(0, written),
    );
  });

  const writeBzip = symbols.opfs_bzip_write_parallel;
  const writeBzipParallel: WriteBzipParallel | undefined = writeBzip && ((input, capacity, options) => {
    live();
    const request = admitBzipParallelWrite(input, capacity, options);
    const bytes = toRequestBytes(request.bytes);
    const target = new Uint8Array(capacity);
    const receipt = new Uint8Array(bzipReceiptBytes);
    const code = writeBzip(bytes, bytes.length, target, capacity, request.packed, request.workers, receipt);
    return bzipParallelWriteReceipt(
      code,
      receipt,
      request,
      (written) => target.subarray(0, written),
    );
  });

  const openBzipStream = symbols.opfs_bzip_stream_open;
  const stepBzipStream = symbols.opfs_bzip_stream_step;
  const createBzipStreamSession: CreateBzipStreamSession | undefined = openBzipStream && stepBzipStream &&
    ((limits) => {
      live();
      const handle = openBzipStream(packBzipLimits(limits));
      if (!handle) throw bzipStreamOpenError();
      const { shut } = state(handle, 0);
      let closed = false;
      const stream: ReturnType<CreateBzipStreamSession> = {
        step(input, capacity, final) {
          live();
          if (closed) throw new TypeError("The BZip2 stream is closed.");
          const bytes = admitBzipStep(input, capacity, final);
          const output = new Uint8Array(capacity);
          const receipt = new Uint8Array(bzipReceiptBytes);
          const code = stepBzipStream(
            handle,
            toRequestBytes(bytes),
            bytes.length,
            output,
            capacity,
            Number(final),
            receipt,
          );
          return bzipStreamStep(
            code,
            receipt,
            bytes.length,
            capacity,
            final,
            (written) => written === capacity ? output : output.slice(0, written),
          );
        },
        [Symbol.dispose]() {
          closed = true;
          collected.unregister(stream);
          shut();
        },
      };
      collected.register(stream, handle, stream);
      return stream;
    });

  const stepBzipWriter = symbols.opfs_bzip_write_step;
  function bindBzipWriter(limits: BzipWriterLimitsType, open: (packed: Uint8Array) => number, workers = 0) {
    live();
    const handle = open(packBzipWriterLimits(limits));
    if (!handle) throw bzipStreamOpenError();
    const { shut } = state(handle, 0);
    const outputChunkBytes = limits.outputChunkBytes;
    let closed = false;
    const writer: ReturnType<CreateBzipWriter> = {
      step(input, capacity, final) {
        live();
        if (closed) throw new TypeError("The BZip2 writer is closed.");
        if (capacity > outputChunkBytes) throw new RangeError("BZip2 output exceeds the admitted span.");
        const bytes = toRequestBytes(admitBzipStep(input, capacity, final));
        const output = new Uint8Array(capacity);
        const receipt = new Uint8Array(bzipReceiptBytes);
        const code = stepBzipWriter!(handle, bytes, bytes.length, output, capacity, Number(final), receipt);
        // This step owns its backing buffer. Returning a prefix view avoids a second
        // output allocation and later steps cannot overwrite previously returned bytes.
        return bzipWriteStep(
          code,
          receipt,
          bytes.length,
          capacity,
          final,
          (written) => output.subarray(0, written),
          workers,
        );
      },
      [Symbol.dispose]() {
        closed = true;
        collected.unregister(writer);
        shut();
      },
    };
    collected.register(writer, handle, writer);
    return writer;
  }
  const openBzipWriter = symbols.opfs_bzip_write_open;
  const createBzipWriter: CreateBzipWriter | undefined = openBzipWriter && stepBzipWriter &&
    ((limits) => bindBzipWriter(limits, openBzipWriter));
  const openBzipThreadedWriter = symbols.opfs_bzip_write_threaded_open;
  const createBzipThreadedWriter: CreateBzipThreadedWriter | undefined = openBzipThreadedWriter && stepBzipWriter &&
    ((limits, workers) =>
      bindBzipWriter(limits, (packed) => openBzipThreadedWriter(packed, admitBzipWorkers(workers)), workers));

  const openLz4Writer = symbols.opfs_lz4_write_open;
  const stepLz4Writer = symbols.opfs_lz4_write_step;
  const openLz4ThreadedWriter = symbols.opfs_lz4_write_threaded_open;
  const bindLz4Writer = (handle: number, step: NonNullable<typeof stepLz4Writer>) => {
    const { shut } = state(handle, 0);
    let closed = false;
    const writer: ReturnType<CreateLz4Writer> = {
      step(input, capacity, final) {
        live();
        if (closed) throw new TypeError("The LZ4 writer is closed.");
        const bytes = admitLz4FrameStep(input, capacity, final);
        const output = new Uint8Array(capacity);
        const receipt = new Uint8Array(lz4WriteReceiptBytes);
        const code = step(
          handle,
          toRequestBytes(bytes),
          bytes.length,
          output,
          capacity,
          Number(final),
          receipt,
        );
        return lz4WriteStep(
          code,
          receipt,
          bytes.length,
          capacity,
          (written) => written === capacity ? output : output.slice(0, written),
        );
      },
      [Symbol.dispose]() {
        closed = true;
        collected.unregister(writer);
        shut();
      },
    };
    collected.register(writer, handle, writer);
    return writer;
  };
  const createLz4Writer: CreateLz4Writer | undefined = openLz4Writer && stepLz4Writer && ((limits) => {
    live();
    return bindLz4Writer(openLz4Writer(...admitLz4Writer(limits)), stepLz4Writer);
  });
  const openLegacyWriter = symbols.opfs_lz4_legacy_write_open;
  const createLegacyLz4Writer: CreateLegacyLz4Writer | undefined = openLegacyWriter && stepLz4Writer && ((limits) => {
    live();
    return bindLz4Writer(openLegacyWriter(...admitLegacyLz4Writer(limits)) >>> 0, stepLz4Writer);
  });
  const openLz4Dictionary = symbols.opfs_lz4_write_dictionary_open;
  const createLz4DictionaryWriter: CreateLz4DictionaryWriter | undefined = openLz4Dictionary && stepLz4Writer &&
    ((limits, dictionary, workers) => {
      live();
      const preset = admitLz4DictionaryWriter(limits, dictionary);
      const handle = openLz4Dictionary(
        ...preset.limits,
        toRequestBytes(preset.bytes),
        preset.bytes.length,
        workers === undefined ? 0 : admitLz4Threads(workers),
      );
      return bindLz4Writer(handle, stepLz4Writer);
    });

  const createLz4ThreadedWriter: CreateLz4ThreadedWriter | undefined = openLz4ThreadedWriter && stepLz4Writer &&
    ((limits, workers = 2) => {
      live();
      return bindLz4Writer(openLz4ThreadedWriter(...admitLz4Writer(limits), admitLz4Threads(workers)), stepLz4Writer);
    });

  const lzip = symbols.opfs_lzip_member;
  const readLzipMember: LzipMemberRead | undefined = lzip && ((source, length) => {
    live();
    checkLzipLength(length);
    const bytes = toRequestBytes(admitLzipBytes(source));
    const output = new Uint8Array(length);
    checkLzipStatus(lzip(bytes, bytes.length, output, length));
    return output;
  });

  const lzipWrite = symbols.opfs_lzip_write_member;
  const writeLzipMember: LzipMemberWrite | undefined = lzipWrite && ((source, limit) => {
    live();
    const { bytes, capacity } = admitLzipWrite(source, limit);
    const input = toRequestBytes(bytes);
    const output = new Uint8Array(capacity);
    const written = lzipWrite(input, input.length, output, capacity);
    if (written < 0) checkLzipWriteStatus(written);
    checkLzipWritten(written, capacity);
    return written === capacity ? output : output.slice(0, written);
  });

  const lzipParallel = symbols.opfs_lzip_write_parallel;
  const writeLzipParallel: LzipParallelWrite | undefined = lzipParallel && ((source, limit, memberBytes, workers) => {
    live();
    const { bytes, capacity } = admitLzipParallel(source, limit, memberBytes, workers);
    const input = toRequestBytes(bytes);
    const output = new Uint8Array(capacity);
    const written = lzipParallel(input, input.length, output, capacity, memberBytes, workers);
    if (written < 0) checkLzipWriteStatus(written);
    checkLzipWritten(written, capacity);
    return written === capacity ? output : output.slice(0, written);
  });

  const snappy = symbols.opfs_snappy_chunk;
  const readSnappyChunk: SnappyChunkRead | undefined = snappy && ((kind, body, length) => {
    live();
    const bytes = toRequestBytes(admitSnappyChunk(kind, body, length));
    const output = new Uint8Array(length);
    checkSnappyChunk(snappy(kind, bytes, bytes.length, output, length));
    return output;
  });

  const snappyWrite = symbols.opfs_snappy_write_chunk;
  const writeSnappyChunk: SnappyChunkWrite | undefined = snappyWrite && ((strategy, source) => {
    live();
    const { bytes, mode, capacity } = admitSnappyWrite(strategy, source);
    const input = toRequestBytes(bytes);
    const output = new Uint8Array(capacity);
    const written = snappyWrite(mode, input, input.length, output, capacity);
    checkSnappyWrite(written, capacity);
    return output.subarray(0, written);
  });

  const snappyParallel = symbols.opfs_snappy_read_parallel;
  const readSnappyParallel: SnappyParallelRead | undefined = snappyParallel && ((source, options) => {
    live();
    const { bytes, maxOutputBytes, maxChunks, workers } = admitSnappyParallel(source, options);
    const input = toRequestBytes(bytes);
    const output = new Uint8Array(maxOutputBytes);
    const written = snappyParallel(input, input.length, output, output.length, maxChunks, workers);
    if (written < 0) checkSnappyChunk(written);
    if (written > output.length) throw new TypeError("Invalid native Snappy output width.");
    return written === output.length ? output : output.slice(0, written);
  });

  const snappyWriteParallel = symbols.opfs_snappy_write_parallel;
  const writeSnappyParallel: SnappyParallelWrite | undefined = snappyWriteParallel && ((source, options) => {
    live();
    const { bytes, capacity, maxChunks, workers, mode } = admitSnappyParallelWrite(source, options);
    const input = toRequestBytes(bytes);
    const output = new Uint8Array(capacity);
    const written = snappyWriteParallel(mode, input, input.length, output, capacity, maxChunks, workers);
    checkSnappyWrite(written, capacity, 10);
    return output.subarray(0, written);
  });

  return {
    backend: "ffi",
    ...(readLzipMember ? { readLzipMember } : {}),
    ...(writeLzipMember ? { writeLzipMember } : {}),
    ...(writeLzipParallel ? { writeLzipParallel } : {}),
    ...(readSnappyParallel ? { readSnappyParallel } : {}),
    ...(writeSnappyParallel ? { writeSnappyParallel } : {}),
    ...(readSnappyChunk ? { readSnappyChunk } : {}),
    ...(writeSnappyChunk ? { writeSnappyChunk } : {}),
    ...(createLz4FrameDecoder ? { createLz4FrameDecoder } : {}),
    ...(createLegacyLz4FrameDecoder ? { createLegacyLz4FrameDecoder } : {}),
    ...(createLegacyLz4Writer ? { createLegacyLz4Writer } : {}),
    ...(readBzipParallel ? { readBzipParallel } : {}),
    ...(writeBzipParallel ? { writeBzipParallel } : {}),
    ...(createBzipStreamSession ? { createBzipStreamSession } : {}),
    ...(createBzipWriter ? { createBzipWriter } : {}),
    ...(createBzipThreadedWriter ? { createBzipThreadedWriter } : {}),
    ...(createLz4SequenceSession ? { createLz4SequenceSession } : {}),
    ...(createLz4Writer ? { createLz4Writer } : {}),
    ...(createLz4DictionaryWriter ? { createLz4DictionaryWriter } : {}),
    ...(createLz4ThreadedWriter ? { createLz4ThreadedWriter } : {}),
    ...(readLz4FrameParallel ? { readLz4FrameParallel } : {}),
    ...(readLegacyLz4FrameParallel ? { readLegacyLz4FrameParallel } : {}),
    ...(writeLegacyLz4FrameParallel ? { writeLegacyLz4FrameParallel } : {}),
    ...(writeLz4FrameParallel ? { writeLz4FrameParallel } : {}),
    ...(createDeflateDecoder ? { createDeflateDecoder } : {}),
    ...(createGzipMembersDecoder ? { createGzipMembersDecoder } : {}),
    ...(createZlibDictionaryDecoder ? { createZlibDictionaryDecoder } : {}),
    ...(createZlibDictionaryEncoder ? { createZlibDictionaryEncoder } : {}),
    ...(createDeflateEncoder ? { createDeflateEncoder } : {}),
    ...(createFixedDeflateEncoder ? { createFixedDeflateEncoder } : {}),
    ...(writeFixedDeflateParallel ? { writeFixedDeflateParallel } : {}),
    ...(writeZlibDictionaryParallel ? { writeZlibDictionaryParallel } : {}),
    ...(symbols.opfs_s3_plan_upload
      ? {
        planS3Multipart(frame, result) {
          live();
          if (frame.length !== 27 || result.length !== 12) return -28;
          const output = new Uint8Array(12);
          const status = symbols.opfs_s3_plan_upload!(toRequestBytes(frame), frame.length, output);
          if (status === 0) result.set(output);
          return status;
        },
      }
      : {}),
    checkS3(frame) {
      live();
      const check = symbols.opfs_s3_check;
      if (!check) throw new TypeError("Open the FFI library with S3 enabled.");
      if (frame.length > 2048) return -23;
      const bytes = toRequestBytes(frame);
      return check(bytes, bytes.length);
    },
    readDeflate(source, format, length) {
      live();
      const read = symbols.opfs_deflate_read;
      if (!read) throw new TypeError("Open the FFI library with DEFLATE enabled.");
      const { bytes, mode } = admitDeflate(source, format, length);
      const output = new Uint8Array(length);
      checkDeflateStatus(read(toRequestBytes(bytes), bytes.length, mode, output, length));
      return output;
    },
    writeDeflate(source, format, maxOutputBytes) {
      live();
      const write = symbols.opfs_deflate_write;
      if (!write) throw new TypeError("Open the FFI library with DEFLATE writing enabled.");
      const { bytes, mode, length } = admitDeflateWrite(source, format, maxOutputBytes);
      const output = new Uint8Array(length);
      checkDeflateStatus(write(toRequestBytes(bytes), bytes.length, mode, output, length));
      return output;
    },
    writeFixedDeflate(source, format, maxOutputBytes) {
      live();
      const write = symbols.opfs_deflate_fixed_write;
      if (!write) throw new TypeError("Open the FFI library with fixed DEFLATE writing enabled.");
      const { bytes, mode, length } = admitDeflateWrite(source, format, maxOutputBytes, true);
      const output = new Uint8Array(length);
      const written = fixedWritten(write(toRequestBytes(bytes), bytes.length, mode, output, length), length);
      return written === length ? output : output.slice(0, written);
    },
    readBinHex(source, fork, offset, length, options) {
      live();
      const read = symbols.opfs_binhex_read;
      if (!read) throw new TypeError("Open the FFI library with BinHex enabled.");
      const { bytes, flags } = admitBinHex(source, fork, offset, length, options);
      const output = new Uint8Array(length);
      const evidence = binHexEvidence(read(toRequestBytes(bytes), bytes.length, offset, flags, output, length));
      return { bytes: output, ...evidence };
    },
    indexXar(archive) {
      live();
      const index = symbols.opfs_xar_index;
      if (!index) throw new TypeError("Open the FFI library with the XAR index enabled.");
      const bytes = toRequestBytes(admitXarIndex(archive));
      const size = xarIndexSize(index(bytes, bytes.length, new Uint8Array(), 0));
      const packet = new Uint8Array(size);
      if (xarIndexSize(index(bytes, bytes.length, packet, size)) !== size) {
        throw new TypeError("XAR index width changed between calls.");
      }
      return xarIndex(packet);
    },
    indexXarAt(source) {
      live();
      const index = symbols.opfs_xar_index_at;
      if (!index) throw new TypeError("Open the FFI library with positional XAR enabled.");
      return withXarSource(source, (size, callback, result) => {
        const width = xarIndexSize(result(index(size, callback, null, new Uint8Array(), 0)));
        const packet = new Uint8Array(width);
        if (xarIndexSize(result(index(size, callback, null, packet, width))) !== width) {
          throw new TypeError("XAR index width changed between calls.");
        }
        return xarIndex(packet);
      });
    },
    readXarAt(source, path, offset, length, options) {
      live();
      const read = symbols.opfs_xar_read_at;
      if (!read) throw new TypeError("Open the FFI library with positional XAR enabled.");
      const attribute = options?.attribute;
      const { key } = xarTarget(path, offset, length, attribute);
      const flags = xarFlags(options?.verify, attribute !== undefined);
      return withXarSource(source, (size, callback, result) => {
        const output = new Uint8Array(length);
        const receipt = new Uint8Array(xarReceiptBytes);
        const code = result(
          read(size, callback, null, key, key.length, BigInt(offset), output, length, flags, receipt),
        );
        return xarSelection(code, receipt, output);
      });
    },
    readXarBatchAt(source, items, options) {
      live();
      const batch = symbols.opfs_xar_batch_at;
      if (!batch) throw new TypeError("Open the FFI library with positional XAR batches enabled.");
      const { request, flags, capacity, lengths } = packXarBatch(items, options);
      return withXarSource(source, (size, callback, result) => {
        const output = new Uint8Array(capacity);
        checkXarStatus(result(batch(size, callback, null, request, request.length, flags, output, capacity)));
        return xarBatchSelections(output, lengths, capacity);
      });
    },
    readXarBatch(archive, items, options) {
      live();
      const batch = symbols.opfs_xar_batch;
      if (!batch) throw new TypeError("Open the FFI library with XAR batch reads enabled.");
      const { bytes, request, workers, flags, capacity, lengths } = admitXarBatch(archive, items, options);
      const output = new Uint8Array(capacity);
      checkXarStatus(
        batch(toRequestBytes(bytes), bytes.length, request, request.length, workers, flags, output, capacity),
      );
      return xarBatchSelections(output, lengths, capacity);
    },
    readXar(archive, path, offset, length, options) {
      live();
      const read = symbols.opfs_xar_read;
      if (!read) throw new TypeError("Open the FFI library with XAR enabled.");
      const { bytes, key, flags } = admitXar(archive, path, offset, length, options);
      const output = new Uint8Array(length);
      const receipt = new Uint8Array(xarReceiptBytes);
      const status = read(
        toRequestBytes(bytes),
        bytes.length,
        key,
        key.length,
        BigInt(offset),
        output,
        length,
        flags,
        receipt,
      );
      return xarSelection(status, receipt, output);
    },
    readXz(source, offset, length) {
      live();
      const bytes = toRequestBytes(admitXz(source, offset, length));
      const read = symbols.opfs_xz_read;
      if (!read) throw new TypeError("Open the FFI library with XZ enabled.");
      const output = new Uint8Array(length);
      checkXzStatus(read(bytes, bytes.length, BigInt(offset), output, length));
      return output;
    },
    crc32(bytes, start = 0xffffffff) {
      live();
      return symbols.opfs_crc32(bytes, bytes.length, start >>> 0) >>> 0;
    },
    createCrc64() {
      live();
      const handle = symbols.opfs_crc64_open();
      const { reset, update, finish, shut } = state(handle, 8);
      const check: Crc64Check = {
        reset,
        update,
        [Symbol.dispose]: shut,
        hex: () => new DataView(finish().buffer).getBigUint64(0, true).toString(16).padStart(16, "0"),
      };
      collected.register(check, handle);
      return check;
    },
    createSha256() {
      live();
      const handle = symbols.opfs_sha256_open();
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
    lz4: {
      measure(block, history, maximum) {
        live();
        return status(symbols.opfs_lz4_measure(block, block.length, history, maximum));
      },
      decode(block, history, length) {
        live();
        const out = new Uint8Array(length);
        status(symbols.opfs_lz4_decode(block, block.length, history, history.length, out, length));
        return out;
      },
      hash(bytes) {
        const hash = this.createXxh32();
        try {
          hash.update(bytes);
          return hash.digest();
        } finally {
          hash[Symbol.dispose]?.();
        }
      },
      createXxh32() {
        live();
        const handle = symbols.opfs_xxh32_open();
        const { reset, update, finish, shut } = state(handle, 4);
        const hash: Xxh32Hash = {
          reset,
          update,
          digest: () => new DataView(finish().buffer).getUint32(0, true),
          [Symbol.dispose]: shut,
        };
        collected.register(hash, handle);
        return hash;
      },
    },
    bzip: {
      open(blockBytes) {
        live();
        const handle = symbols.opfs_bzip_open(blockBytes);
        const { shut } = state(handle, 0);
        let closed = false;
        const alive = () => {
          live();
          if (closed) throw new TypeError("The kernel state is closed.");
        };
        const empty = new Uint8Array(0);
        const bzip = {
          start(alphabet: Uint8Array, selectors: Uint8Array, lengths: Uint8Array, trees: number, origin: number) {
            alive();
            const code = symbols.opfs_bzip_start(
              handle,
              alphabet,
              alphabet.length,
              selectors,
              selectors.length,
              lengths,
              lengths.length,
              trees,
              origin,
            );
            if (code === -2) throw new TypeError("The BZip2 block shapes disagree.");
            status(code);
          },
          run(op: number, window: Uint8Array, bit: number, numbers: Float64Array, out?: Uint8Array) {
            alive();
            const raw = new Uint8Array(numbers.buffer, numbers.byteOffset, 72);
            const target = out ?? empty;
            const code = symbols.opfs_bzip_run(handle, op, window, window.length, bit, target, target.length, raw);
            if (code === -1 || code === -2 || code === -3) status(code);
            return code;
          },
          [Symbol.dispose]() {
            closed = true;
            shut();
          },
        };
        collected.register(bzip, handle);
        return bzip;
      },
    },
    lzma: {
      open(dictionaryBytes) {
        live();
        const handle = symbols.opfs_lzma_open(dictionaryBytes);
        const { shut } = state(handle, 0);
        let closed = false;
        const empty = new Uint8Array(0);
        const lzma = {
          call(op: number, window: Uint8Array, numbers: Float64Array, out?: Uint8Array) {
            live();
            if (closed) throw new TypeError("The kernel state is closed.");
            const raw = new Uint8Array(numbers.buffer, numbers.byteOffset, 160);
            const target = out ?? empty;
            const code = symbols.opfs_lzma_call(handle, op, window, window.length, target, target.length, raw);
            if (code === -1 || code === -2 || code === -3) status(code);
            return code;
          },
          [Symbol.dispose]() {
            closed = true;
            shut();
          },
        };
        collected.register(lzma, handle);
        return lzma;
      },
    },
    [Symbol.dispose]() {
      if (disposed) return;
      if (activePositional) throw new TypeError("The FFI library has an active positional XAR read.");
      disposed = true;
      for (const handle of open) symbols.opfs_close(handle);
      open.clear();
      close();
    },
  };
}
