/** Injected host and symbol table for the OPFS C ABI. @module */
import type { BunXarCallbacks, DenoXarCallbacks, NodeXarLibrary } from "../xar-ffi.ts";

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
  /** Write the 12-byte multipart plan after admitting the versioned request. Returns zero on success. */
  opfs_s3_plan_upload?(frame: Uint8Array, length: number, output: Uint8Array): number;
  /** Validate the versioned S3 request frame and return its native status. */
  opfs_s3_check?(frame: Uint8Array, length: number): number;
  /** Return the DEFLATE mode tag for a decoder that consumes concatenated GZIP members. */
  opfs_deflate_gzip_members?(): number;
  /** Open a decoder with a copied zlib preset and its declared ID. Returns a native session handle. */
  opfs_zlib_dictionary_open?(
    id: number,
    suffix: Uint8Array,
    length: number,
    source: number,
    output: number,
    blocks: number,
  ): number;
  /** Open a streaming inflater with format, source, output and block ceilings. */
  opfs_deflate_open?(format: number, input: number, output: number, blocks: number): number;
  /** Open an encoder with a copied zlib preset. Returns a native session handle. */
  opfs_zlib_dictionary_write_open?: NonNullable<FfiSymbolsType["opfs_zlib_dictionary_open"]>;
  /** Open a streaming encoder with the chosen wrapper and lifetime budgets. */
  opfs_deflate_write_open?(format: number, input: number, output: number, blocks: number): number;
  /** Open a streaming fixed-Huffman encoder with the chosen wrapper and lifetime budgets. */
  opfs_deflate_fixed_open?(format: number, input: number, output: number, blocks: number): number;
  /** Advance one session using the borrowed source and destination spans. The receipt records consumption and progress. */
  opfs_deflate_step?(
    handle: number,
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    finalInput: number,
    receipt: Uint8Array,
  ): number;
  /** Read a buffered DEFLATE payload with the selected wrapper and exact decoded byte count. */
  opfs_deflate_read?(source: Uint8Array, size: number, format: number, out: Uint8Array, length: number): number;
  /** Write a wrapped DEFLATE stream using stored blocks. */
  opfs_deflate_write?(source: Uint8Array, size: number, format: number, out: Uint8Array, length: number): number;
  /** Write a wrapped DEFLATE stream with fixed-Huffman coding under the output capacity. */
  opfs_deflate_fixed_write?(source: Uint8Array, size: number, format: number, out: Uint8Array, length: number): number;
  /** Encode independent fixed-Huffman blocks on native threads and assemble a single wrapped stream. */
  opfs_deflate_fixed_write_parallel?(
    source: Uint8Array,
    size: number,
    format: number,
    out: Uint8Array,
    length: number,
    workers: number,
  ): number;
  /** Encode fixed-Huffman blocks with a copied dictionary and frame them as one zlib stream. */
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
  /** Encode independent Snappy chunks on native threads and assemble the framed stream in input order. */
  opfs_snappy_write_parallel?(
    strategy: number,
    source: Uint8Array,
    size: number,
    out: Uint8Array,
    capacity: number,
    chunks: number,
    workers: number,
  ): number;
  /** Decode bounded framed Snappy chunks on native threads in input order. */
  opfs_snappy_read_parallel?(
    source: Uint8Array,
    size: number,
    out: Uint8Array,
    capacity: number,
    chunks: number,
    workers: number,
  ): number;
  /** Write a single framed Snappy chunk, including its masked checksum. */
  opfs_snappy_write_chunk?(
    strategy: number,
    source: Uint8Array,
    size: number,
    out: Uint8Array,
    capacity: number,
  ): number;
  /** Decode one complete Lzip member and verify its trailer before returning success. */
  opfs_lzip_member?(source: Uint8Array, size: number, out: Uint8Array, length: number): number;
  /** Write one independent Lzip member within the provided output capacity. */
  opfs_lzip_write_member?(source: Uint8Array, size: number, out: Uint8Array, capacity: number): number;
  /** Encode independent Lzip members on native threads and preserve member order. */
  opfs_lzip_write_parallel?(
    source: Uint8Array,
    size: number,
    out: Uint8Array,
    capacity: number,
    memberBytes: number,
    workers: number,
  ): number;
  /** Decode a single Snappy frame chunk to the declared output size. */
  opfs_snappy_chunk?(kind: number, body: Uint8Array, size: number, out: Uint8Array, length: number): number;
  /** Read the selected BinHex fork range and report the available CRC evidence. */
  opfs_binhex_read?(
    source: Uint8Array,
    size: number,
    offset: number,
    flags: number,
    out: Uint8Array,
    length: number,
  ): number;
  /** Read a packed selection batch using the synchronous positional callback only during the call. */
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
  /** Read the XAR table of contents through the synchronous positional callback without loading the entire archive. */
  opfs_xar_index_at?(size: bigint, callback: unknown, context: null, out: Uint8Array, capacity: number): number;
  /** Select a XAR member range through the synchronous positional callback. */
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
  /** Parse the table of contents from the borrowed in-memory archive. */
  opfs_xar_index?(archive: Uint8Array, size: number, out: Uint8Array, capacity: number): number;
  /** Read selected ranges from a borrowed archive and return results in request order. */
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
  /** Decode the selected member range from an in-memory XAR archive. */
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
  /** Read a decoded XZ span after verifying the selected compressed blocks. */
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
  /** Open a decoder for one legacy frame with fixed byte and block budgets. */
  opfs_lz4_legacy_frame_open?(source: number, output: number, blockBytes: number, blocks: number): number;
  /** Open a legacy writer with input, output and block ceilings. */
  opfs_lz4_legacy_write_open?(source: number, output: number, blocks: number): number;
  /** Open an ordinary frame decoder with fixed byte and block budgets. */
  opfs_lz4_frame_open?(source: number, output: number, blockBytes: number, blocks: number): number;
  /** Advance a frame decoder and write its consumption and progress receipt alongside the output. */
  opfs_lz4_frame_step?(
    handle: number,
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    final: number,
    receipt: Uint8Array,
  ): number;
  /** Offer source bytes and an optional decoded-block grant. The receipt can request a dictionary or admission. */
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
  /** Open a decoder for concatenated ordinary and skippable LZ4 frames. */
  opfs_lz4_sequence_open?(source: number, output: number, blockBytes: number, blocks: number, frames: number): number;
  /** Offer input and an optional decoded-block grant to a concatenated-frame decoder. */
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
  /** Open a sequence decoder that also admits legacy frames. */
  opfs_lz4_mixed_sequence_open?: FfiSymbolsType["opfs_lz4_sequence_open"];
  /** Advance the mixed frame sequence and report ordinary, skipped and legacy frame counts. */
  opfs_lz4_mixed_sequence_offer?: FfiSymbolsType["opfs_lz4_sequence_offer"];
  /** Open an LZ4 frame writer that copies the preset before returning. */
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
  /** Open a modern frame writer with explicit framing flags and work ceilings. */
  opfs_lz4_write_open?(
    source: number,
    output: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
  ): number;
  /** Open a writer that encodes independent blocks on native threads. */
  opfs_lz4_write_threaded_open?(
    source: number,
    output: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
    workers: number,
  ): number;
  /** Offer source bytes to the writer and copy progress into the receipt. */
  opfs_lz4_write_step?(
    handle: number,
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    final: number,
    receipt: Uint8Array,
  ): number;
  /** Encode independent modern blocks in parallel and assemble one frame. */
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
  /** Encode independent blocks with the same preset and assemble one modern frame. */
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
  /** Decode independent blocks from a legacy frame on native threads. */
  opfs_lz4_legacy_frame_read_parallel?: FfiSymbolsType["opfs_lz4_frame_read_parallel"];
  /** Encode independent blocks into one legacy frame on native threads. */
  opfs_lz4_legacy_frame_write_parallel?(
    input: Uint8Array,
    length: number,
    output: Uint8Array,
    capacity: number,
    blocks: number,
    workers: number,
    receipt: Uint8Array,
  ): number;
  /** Decode an independent-block frame on native threads under the configured budgets. */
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
  /** Measure a raw block's decoded length with the supplied history length and expansion limit. */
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
  /** Encode an ordered BZip2 stream using native block workers. */
  opfs_bzip_write_parallel?(
    source: Uint8Array,
    length: number,
    destination: Uint8Array,
    capacity: number,
    limits: Uint8Array,
    workers: number,
    receipt: Uint8Array,
  ): number;
  /** Open a streaming BZip2 decoder from the packed budget record. */
  opfs_bzip_stream_open?(limits: Uint8Array): number;
  /** Decode one input span within the output capacity. The receipt carries progress and work counters. */
  opfs_bzip_stream_step?(
    handle: number,
    source: Uint8Array,
    length: number,
    destination: Uint8Array,
    capacity: number,
    final: number,
    receipt: Uint8Array,
  ): number;
  /** Open a streaming BZip2 writer from the packed budget record. */
  opfs_bzip_write_open?(limits: Uint8Array): number;
  /** Open a BZip2 writer that prepares independent blocks on native threads. */
  opfs_bzip_write_threaded_open?(limits: Uint8Array, workers: number): number;
  /** Advance the writer and report produced bytes, consumed bytes and work in the receipt. */
  opfs_bzip_write_step?(
    handle: number,
    source: Uint8Array,
    length: number,
    destination: Uint8Array,
    capacity: number,
    final: number,
    receipt: Uint8Array,
  ): number;
  /** Open a verifier limited to one BZip2 block of the supplied size. */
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
