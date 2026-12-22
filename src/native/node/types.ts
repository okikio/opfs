/** Node-API addon constructors and their synchronous byte-span contracts. @module */
import type {
  Lz4DictionaryWriteArgs,
  Lz4FrameLimitsArgs,
  Lz4LegacyWriteArgs,
  Lz4SequenceLimitsArgs,
  Lz4WriteArgs,
} from "../lz4.ts";

/** Owned output and binary progress record returned by one native call. */
export interface NodeStepType {
  /** Operation-specific ABI status. The adapter interprets it before exposing any output. */
  status: number;
  /** Operation-specific binary record of consumed and written bytes, plus any counters. */
  receipt: Uint8Array;
  /** Bytes written during this call. A later native call cannot overwrite them. */
  bytes: Uint8Array;
}

/** A synchronous BZip2 cursor over caller-provided input spans. */
export interface NodeBzipSessionType {
  /** Advance the native decoder using a bounded view of the supplied ArrayBuffer and return output and a progress receipt. */
  step(source: ArrayBuffer, offset: number, length: number, capacity: number, final: boolean): NodeStepType;
  /** Release the native session and its working storage. */
  close(): void;
}

/** The Node-API LZ4 writer session. Call close when the native session is no longer needed. */
export interface NodeLz4WriterType {
  /** Advance the native writer using a bounded view of the supplied ArrayBuffer and return output and a progress receipt. */
  step(source: ArrayBuffer, offset: number, length: number, capacity: number, final: boolean): NodeStepType;
  /** Release the native session and its working storage. */
  close(): void;
}

/** The exports of the `@okikio/opfs-native` addon, protocol version 1. */
export interface NodeAddon {
  /** The protocol version of the addon. */
  readonly ABI_VERSION: number;
  /** Native ABI tag indicating support for concatenated GZIP members. */
  readonly DEFLATE_GZIP_MEMBERS?: number;
  /** Validates one bounded S3 frame. */
  s3Check?(frame: Uint8Array): number;
  /** Plan a known-length multipart upload from the versioned request and return the packed plan or a refusal status. */
  s3PlanUpload?(frame: Uint8Array): number | Uint8Array;
  /** Decode an independent-block frame on native threads under the configured budgets. */
  lz4FrameReadParallel?(
    source: ArrayBuffer,
    offset: number,
    length: number,
    capacity: number,
    blockBytes: number,
    blocks: number,
    workers: number,
  ): NodeStepType;
  /** Decode independent blocks from a legacy frame on native threads. */
  lz4LegacyFrameReadParallel?: NodeAddon["lz4FrameReadParallel"];
  /** Encode independent blocks into one legacy frame on native threads. */
  lz4LegacyFrameWriteParallel?(
    source: ArrayBuffer,
    offset: number,
    length: number,
    capacity: number,
    blocks: number,
    workers: number,
  ): NodeStepType;
  /** Encode independent modern blocks in parallel and assemble one frame. */
  lz4FrameWriteParallel?(
    source: ArrayBuffer,
    offset: number,
    length: number,
    capacity: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
    workers: number,
  ): NodeStepType;
  /** Encode independent blocks with the same preset and assemble one modern frame. */
  lz4FrameWriteDictionaryParallel?(
    source: ArrayBuffer,
    offset: number,
    length: number,
    capacity: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
    workers: number,
    id: number,
    preset: ArrayBuffer,
    presetOffset: number,
    presetLength: number,
  ): NodeStepType;
  /** Construct a modern LZ4 frame decoder under the supplied byte and block ceilings. */
  readonly Lz4Frame?: new (source: number, output: number, blockBytes: number, blocks: number) => {
    step(
      input: Uint8Array,
      capacity: number,
      final: boolean,
    ): NodeStepType;
    offer?(
      input: Uint8Array,
      capacity: number,
      final: boolean,
      grant?: number,
    ): NodeStepType;
    enableDictionaries?(): number;
    provideDictionary?(offset: number, length: number, source?: ArrayBuffer): number;
    close(): void;
  };
  /** Construct an incremental decoder for a legacy frame. */
  createLegacyLz4Frame?(...limits: Lz4FrameLimitsArgs): InstanceType<NonNullable<NodeAddon["Lz4Frame"]>>;
  /** Construct an incremental writer for a legacy frame. */
  createLegacyLz4Writer?(...limits: Lz4LegacyWriteArgs): NodeLz4WriterType;
  /** Construct a decoder for a sequence of modern and skippable frames. */
  readonly Lz4Sequence?: new (source: number, output: number, blockBytes: number, blocks: number, frames: number) => {
    offer(
      source: ArrayBuffer,
      offset: number,
      length: number,
      capacity: number,
      final: boolean,
      grant?: number,
    ): NodeStepType;
    enableDictionaries?(): number;
    provideDictionary?(offset: number, length: number, source?: ArrayBuffer): number;
    close(): void;
  };
  /** Construct a sequence decoder that also admits legacy frames. */
  createMixedLz4Sequence?(
    ...limits: Lz4SequenceLimitsArgs
  ): InstanceType<NonNullable<NodeAddon["Lz4Sequence"]>>;
  /** Construct an incremental modern LZ4 writer with explicit framing flags. */
  readonly Lz4Writer?: {
    new (...limits: Lz4WriteArgs): NodeLz4WriterType;
  };
  /** Construct a writer that copies and uses the supplied preset history. */
  createLz4DictionaryWriter?(
    ...parameters: [
      ...Lz4DictionaryWriteArgs,
      offset: number,
      length: number,
      workers: number,
      preset: ArrayBuffer,
    ]
  ): NodeLz4WriterType;
  /** Construct a writer that prepares independent blocks on native threads. */
  createLz4ThreadedWriter?(...limits: [...Lz4WriteArgs, workers: number]): NodeLz4WriterType;
  /** Construct a bounded incremental inflater for the chosen wrapper. */
  readonly DeflateStream?: new (format: number, input: number, output: number, blocks: number) => {
    step(input: Uint8Array, capacity: number, finalInput: boolean): { read: number; status: number; bytes: Uint8Array };
    close(): void;
  };
  /** Construct a bounded incremental encoder for the chosen wrapper. */
  readonly DeflateEncoder?: new (
    format: number,
    input: number,
    output: number,
    blocks: number,
    fixed?: boolean,
  ) => InstanceType<NonNullable<NodeAddon["DeflateStream"]>>;
  /** Construct a zlib inflater with the named preset. */
  createZlibDictionaryDecoder?(
    id: number,
    suffix: Uint8Array,
    source: number,
    output: number,
    blocks: number,
  ): InstanceType<NonNullable<NodeAddon["DeflateStream"]>>;
  /** Construct a zlib encoder with the named preset. */
  createZlibDictionaryEncoder?: NonNullable<NodeAddon["createZlibDictionaryDecoder"]>;
  /** Read a buffered DEFLATE payload with the selected wrapper and exact decoded byte count. */
  deflateRead?(source: Uint8Array, format: number, length: number): Uint8Array;
  /** Write a wrapped DEFLATE stream using stored blocks. */
  deflateWrite?(source: Uint8Array, format: number, length: number): Uint8Array;
  /** Write a wrapped DEFLATE stream with fixed-Huffman coding under the output capacity. */
  deflateFixedWrite?(source: Uint8Array, format: number, capacity: number): Uint8Array;
  /** The raw entry point borrows a non-shared backing and an exact subrange until its workers join. */
  deflateFixedWriteParallel?(
    source: ArrayBuffer,
    offset: number,
    length: number,
    format: number,
    capacity: number,
    workers: number,
  ): Uint8Array;
  /** Encode independent Snappy chunks on native threads and assemble the framed stream in input order. */
  snappyWriteParallel?(
    strategy: number,
    source: ArrayBuffer,
    offset: number,
    size: number,
    capacity: number,
    chunks: number,
    workers: number,
  ): { bytes: Uint8Array; status: number };
  /** Decode bounded framed Snappy chunks on native threads in input order. */
  snappyReadParallel?(
    source: ArrayBuffer,
    offset: number,
    size: number,
    capacity: number,
    chunks: number,
    workers: number,
  ): { bytes: Uint8Array; status: number };
  /** Write a single framed Snappy chunk, including its masked checksum. */
  snappyWriteChunk?(
    strategy: number,
    source: ArrayBuffer,
    offset: number,
    size: number,
  ): { bytes: Uint8Array; status: number };
  /** Decode a single Snappy frame chunk to the declared output size. */
  snappyChunk?(
    kind: number,
    body: ArrayBuffer,
    offset: number,
    size: number,
    length: number,
  ): { bytes: Uint8Array; status: number };
  /** Decode one complete Lzip member and verify its trailer before returning success. */
  lzipMember?(source: ArrayBuffer, offset: number, size: number, length: number): { bytes: Uint8Array; status: number };
  /** Write one independent Lzip member within the provided output capacity. */
  lzipWriteMember?(
    source: ArrayBuffer,
    offset: number,
    size: number,
    capacity: number,
  ): { bytes: Uint8Array; status: number };
  /** Encode independent Lzip members on native threads and preserve member order. */
  lzipWriteParallel?(
    source: ArrayBuffer,
    offset: number,
    size: number,
    capacity: number,
    memberBytes: number,
    workers: number,
  ): { bytes: Uint8Array; status: number };
  /** Read the selected BinHex fork range and report the available CRC evidence. */
  binhexRead?(source: Uint8Array, offset: number, length: number, flags: number): { bytes: Uint8Array; status: number };
  /** Read selected ranges from a borrowed archive and return results in request order. */
  xarBatch?(
    source: ArrayBuffer,
    sourceOffset: number,
    sourceLength: number,
    request: ArrayBuffer,
    workers: number,
    flags: number,
  ): Uint8Array;
  /** Read a packed selection batch using the synchronous positional callback only during the call. */
  xarBatchAt?(
    size: number,
    read: (offset: number, length: number) => ArrayBuffer | null,
    request: ArrayBuffer,
    flags: number,
  ): Uint8Array | number;
  /** Read the XAR table of contents through the synchronous positional callback without loading the entire archive. */
  xarIndexAt?(size: number, read: (offset: number, length: number) => ArrayBuffer | null): Uint8Array | number;
  /** Select a XAR member range through the synchronous positional callback. */
  xarReadAt?(
    size: number,
    read: (offset: number, length: number) => ArrayBuffer | null,
    path: string,
    offset: number,
    length: number,
    flags: number,
  ): { bytes: Uint8Array<ArrayBuffer>; receipt: Uint8Array } | number;
  /** Parse the table of contents from the borrowed in-memory archive. */
  xarIndex?(source: ArrayBuffer, sourceOffset: number, sourceLength: number): Uint8Array;
  /** Decode the selected member range from an in-memory XAR archive. */
  xarRead?(
    source: ArrayBuffer,
    sourceOffset: number,
    sourceLength: number,
    path: ArrayBuffer,
    offset: number,
    length: number,
    flags: number,
  ): { bytes: Uint8Array<ArrayBuffer>; receipt: Uint8Array };
  /** Read a decoded XZ span after verifying the selected compressed blocks. */
  xzRead?(source: Uint8Array, offset: number, length: number): Uint8Array;
  /** Encode fixed-Huffman blocks with a copied dictionary and frame them as one zlib stream. */
  deflateFixedDictionaryWriteParallel?(
    source: ArrayBuffer,
    offset: number,
    length: number,
    id: number,
    suffix: ArrayBuffer,
    capacity: number,
    workers: number,
  ): Uint8Array;
  /** Advances a CRC-32 register over `bytes`. */
  crc32(bytes: Uint8Array, state: number): number;
  /** A CRC-64/XZ check class. */
  readonly Crc64: new () => Crc64Check;
  /** A SHA-256 digest class. */
  readonly Sha256: new () => Checksum & { digest(): Uint8Array };
  /** An XXH32 class with seed zero. */
  readonly Xxh32: new () => Checksum & { digest(): number };
  /** Measures one LZ4 block: its decoded size, or `LZ4_STATUS_BASE - e` for block error `e`. */
  lz4Measure(block: Uint8Array, history: number, maximum: number): number;
  /** Decodes one LZ4 block. Throws an error whose message is the status `LZ4_STATUS_BASE - e`. */
  lz4Decode(block: Uint8Array, history: Uint8Array, length: number): Uint8Array;
  /** A BZip2 block state class; see `crates/node/src/lib.rs`. */
  bzipReadParallel?(
    source: ArrayBuffer,
    offset: number,
    length: number,
    capacity: number,
    limits: ArrayBuffer,
    workers: number,
  ): NodeStepType;
  /** Encode an ordered BZip2 stream using native block workers. */
  bzipWriteParallel?(
    source: ArrayBuffer,
    offset: number,
    length: number,
    capacity: number,
    limits: ArrayBuffer,
    workers: number,
  ): NodeStepType;
  /** Construct a bounded native BZip2 decoder, or return null if the packed budget is refused. */
  createBzipStream?(limits: ArrayBuffer): NodeBzipSessionType | null;
  /** Construct a bounded native BZip2 writer, or return null if the packed budget is refused. */
  createBzipWriter?(limits: ArrayBuffer): NodeBzipSessionType | null;
  /** Construct a writer that prepares blocks concurrently, or return null if the budget is refused. */
  createBzipThreadedWriter?(limits: ArrayBuffer, workers: number): NodeBzipSessionType | null;
  /** Construct a bounded verifier for one BZip2 block. */
  readonly Bzip: new (blockBytes: number) => {
    start(alphabet: Uint8Array, selectors: Uint8Array, lengths: Uint8Array, trees: number, origin: number): boolean;
    run(op: number, window: Uint8Array, bit: number, numbers: Float64Array, outLength: number): Float64Array;
    output(): Uint8Array;
  };
  /** An LZMA state class; see `crates/node/src/lib.rs`. */
  readonly Lzma: new (dictionary: number) => {
    call(op: number, window: Uint8Array, numbers: Float64Array, outLength: number): Float64Array;
    output(): Uint8Array;
  };
}
