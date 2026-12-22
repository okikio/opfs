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
 * The instance owns its linear memory. The checksum calls copy inputs in 1 MiB parts. Buffered XZ copies one whole
 * input up to 32 MiB and returns a separate byte array. No view into module memory outlives a call. A state closes when its object is
 * collected. `[Symbol.dispose]()` closes every open state; later calls throw a `TypeError`.
 *
 * @module
 */
import {
  admitBzipStep,
  bzipBlockRecordBytes,
  bzipKernelError,
  bzipReceiptBytes,
  bzipStreamOpenError,
  bzipStreamStep,
  bzipWriteStep,
  type CreateBzipBlockWriter,
  type CreateBzipStreamSession,
  type CreateBzipWriter,
  packBzipLimits,
  packBzipWriterLimits,
  readBzipPreparedBlock,
  readBzipVerification,
  type VerifyBzipBlock,
} from "./bzip.ts";
import { isBytes, toView } from "../bytes.ts";
import { assertExtent } from "../source.ts";
import { blockBytes, fixedBatchBlocks, type FixedCandidateType, fixedCapacity, fixedRecords } from "../codec/match.ts";
import { FormatError } from "../format/error.ts";
import { blockError, LZ4_BLOCK_MAXIMUM } from "../codec/lz4/block.ts";
import { LZ4_LEGACY_BLOCK_BYTES } from "../codec/lz4/block.ts";
import { toHex } from "./mod.ts";
import {
  admitDeflate,
  admitDeflateEncodeStream,
  admitDeflateStep,
  admitDeflateStream,
  admitDeflateWrite,
  admitGzipMembersStream,
  admitZlibDictionary,
  admitZlibDictionaryEncodeStream,
  checkDeflateStatus,
  type CreateDeflateDecoder,
  type CreateDeflateEncoder,
  type CreateGzipMembersDecoder,
  type CreateZlibDictionaryDecoder,
  type CreateZlibDictionaryEncoder,
  type DeflateRead,
  deflateStep,
  type DeflateWrite,
  fixedWritten,
  GZIP_MEMBERS,
} from "./deflate.ts";
import { admitBinHex, binHexEvidence, type BinHexRead } from "./binhex.ts";
import {
  admitXar,
  admitXarIndex,
  checkXarStatus,
  packXarBatch,
  type XarBatchReadSource,
  xarBatchSelections,
  type XarIndex,
  xarIndex,
  xarIndexSize,
  type XarRead,
  xarReceiptBytes,
  xarSelection,
} from "./xar.ts";
import {
  admitLegacyLz4Writer,
  admitLz4DictionaryWriter,
  admitLz4Frame,
  admitLz4FrameStep,
  admitLz4Grant,
  admitLz4Sequence,
  admitLz4Writer,
  bindLz4Dictionary,
  type CreateLegacyLz4Writer,
  type CreateLz4DictionaryWriter,
  type CreateLz4FrameDecoder,
  type CreateLz4SequenceSession,
  type CreateLz4Writer,
  lz4DictionarySuffix,
  lz4FrameOffer,
  lz4FrameOfferBytes,
  lz4FrameReceiptBytes,
  lz4FrameStep,
  lz4MixedSequenceOfferBytes,
  lz4SequenceOffer,
  lz4SequenceOfferBytes,
  lz4WriteReceiptBytes,
  lz4WriteStep,
} from "./lz4.ts";
import { admitXz, checkXzStatus } from "./xz.ts";
import {
  BZIP_STATUS_BASE,
  type BzipKernel,
  type Crc64Check,
  LZ4_STATUS_BASE,
  type Lz4Kernel,
  type LzmaKernel,
  type Native,
  type Sha256Digest,
  WASM_ABI_VERSION,
  type Xxh32Hash,
} from "./types.ts";

export { WASM_ABI_VERSION } from "./types.ts";

/** The largest input that one module call receives. Larger inputs are fed in parts of this size. */
const PART_BYTES = 1024 * 1024;

/** The exports of `opfs.wasm`, protocol version 1. */
interface ExportsType {
  readonly memory: WebAssembly.Memory;
  opfs_abi_version(): number;
  opfs_xz_simd?(): number;
  opfs_s3_plan_upload?(frame: number, length: number, output: number): number;
  opfs_s3_check?(frame: number, length: number): number;
  opfs_deflate_gzip_members?(): number;
  opfs_zlib_dictionary_open?(
    id: number,
    suffix: number,
    length: number,
    source: number,
    output: number,
    blocks: number,
  ): number;
  opfs_deflate_open?(format: number, input: number, output: number, blocks: number): number;
  opfs_zlib_dictionary_write_open?: NonNullable<ExportsType["opfs_zlib_dictionary_open"]>;
  opfs_deflate_write_open?(format: number, input: number, output: number, blocks: number): number;
  opfs_deflate_fixed_open?(format: number, input: number, output: number, blocks: number): number;
  opfs_deflate_step?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    finalInput: number,
    receipt: number,
  ): number;
  opfs_deflate_read?(source: number, size: number, format: number, out: number, length: number): number;
  opfs_deflate_write?(source: number, size: number, format: number, out: number, length: number): number;
  opfs_deflate_fixed_write?(source: number, size: number, format: number, out: number, length: number): number;
  opfs_deflate_fixed_prepare?(source: number, size: number, flags: number, out: number, capacity: number): number;
  opfs_deflate_fixed_dictionary_prepare?(
    source: number,
    size: number,
    flags: number,
    suffix: number,
    suffixLength: number,
    out: number,
    capacity: number,
  ): number;
  opfs_binhex_read?(source: number, size: number, offset: number, flags: number, out: number, length: number): number;
  opfs_xar_batch_header?(prefix: number, size: bigint): number;
  opfs_xar_batch_open?(
    size: bigint,
    prefix: number,
    toc: number,
    tocLength: number,
    request: number,
    requestLength: number,
    flags: number,
    destination: number,
  ): number;
  opfs_xar_batch_next?(handle: number, destination: number): number;
  opfs_xar_batch_offer?(handle: number, bytes: number, length: number): number;
  opfs_xar_batch_result?(handle: number, destination: number, length: number): number;
  opfs_xar_index?(source: number, size: number, out: number, capacity: number): number;
  opfs_xar_read?(
    source: number,
    size: number,
    path: number,
    pathSize: number,
    offset: bigint,
    out: number,
    length: number,
    flags: number,
    receipt: number,
  ): number;
  opfs_xz_read?(source: number, size: number, offset: bigint, out: number, length: number): number;
  opfs_alloc(length: number): number;
  opfs_free(pointer: number, length: number): void;
  opfs_crc32(pointer: number, length: number, state: number): number;
  opfs_crc64_open(): number;
  opfs_sha256_open(): number;
  opfs_update(handle: number, pointer: number, length: number): number;
  opfs_reset(handle: number): number;
  opfs_finish(handle: number, out: number): number;
  opfs_close(handle: number): number;
  opfs_xxh32_open(): number;
  opfs_lz4_dictionary?(handle: number, operation: number, input: number, length: number): number;
  opfs_lz4_legacy_frame_open?(source: number, output: number, blockBytes: number, blocks: number): number;
  opfs_lz4_legacy_write_open?(source: number, output: number, blocks: number): number;
  opfs_lz4_frame_open?(source: number, output: number, blockBytes: number, blocks: number): number;
  opfs_lz4_frame_step?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    receipt: number,
  ): number;
  opfs_lz4_frame_offer?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    grant: number,
    receipt: number,
  ): number;
  opfs_lz4_sequence_open?(source: number, output: number, blockBytes: number, blocks: number, frames: number): number;
  opfs_lz4_sequence_offer?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    grant: number,
    receipt: number,
  ): number;
  opfs_lz4_mixed_sequence_open?: ExportsType["opfs_lz4_sequence_open"];
  opfs_lz4_mixed_sequence_offer?: ExportsType["opfs_lz4_sequence_offer"];
  opfs_lz4_encode_open?(): number;
  opfs_lz4_encode_dictionary_open?(preset: number, length: number): number;
  opfs_lz4_encode_history?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    history: number,
    historyLength: number,
  ): number;
  opfs_lz4_encode?(handle: number, input: number, length: number, output: number, capacity: number): number;
  opfs_lz4_legacy_encode?(handle: number, input: number, length: number, output: number, capacity: number): number;
  opfs_lz4_write_dictionary_open?(
    input: number,
    output: number,
    blockBytes: number,
    blocks: number,
    flags: number,
    size: number,
    id: number,
    preset: number,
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
  opfs_lz4_write_step?(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    receipt: number,
  ): number;
  opfs_lz4_measure(pointer: number, length: number, history: number, maximum: number): number;
  opfs_lz4_decode(
    pointer: number,
    length: number,
    history: number,
    historyLength: number,
    out: number,
    outLength: number,
  ): number;
  opfs_bzip_verify_block?(
    table: number,
    position: number,
    origin: number,
    frequencies: number,
    maxSteps: number,
    maxDecoded: number,
    receipt: number,
  ): number;
  opfs_bzip_prepare_open?(maximum: number): number;
  opfs_bzip_prepare_block?(
    handle: number,
    source: number,
    length: number,
    destination: number,
    capacity: number,
    maxSteps: bigint,
  ): number;
  opfs_bzip_stream_open?(limits: number): number;
  opfs_bzip_stream_step?(
    handle: number,
    source: number,
    length: number,
    destination: number,
    capacity: number,
    final: number,
    receipt: number,
  ): number;
  opfs_bzip_write_open?(limits: number): number;
  opfs_bzip_write_step?(
    handle: number,
    source: number,
    length: number,
    destination: number,
    capacity: number,
    final: number,
    receipt: number,
  ): number;
  opfs_bzip_open(blockBytes: number): number;
  opfs_bzip_start(
    handle: number,
    alphabet: number,
    alphabetLength: number,
    selectors: number,
    selectorsLength: number,
    lengths: number,
    lengthsLength: number,
    trees: number,
    origin: number,
  ): number;
  opfs_lzma_open(dictionary: number): number;
  opfs_lzma_call(
    handle: number,
    op: number,
    window: number,
    windowLength: number,
    out: number,
    outLength: number,
    numbers: number,
  ): number;
  opfs_bzip_run(
    handle: number,
    op: number,
    window: number,
    windowLength: number,
    bit: number,
    out: number,
    outLength: number,
    numbers: number,
  ): number;
}

/** A reusable LZ4 match table owned by one private Wasm instance. */
export interface WasmLz4BlockWriterType extends Disposable {
  /** Compress one block into caller-owned output. Zero requests a stored block and leaves output untouched. */
  encode(source: Uint8Array, destination: Uint8Array): number;
  /** Reuse the match table with a fresh read-only window for a linked block. */
  encodeWithHistory?(source: Uint8Array, destination: Uint8Array, history: Uint8Array): number;
}

/** Kernels in one Wasm instance. Dispose it to close its states. */
export interface WasmNative extends Native, Disposable {
  /** Where the kernels run. */
  readonly backend: "wasm";
  /** Validates a versioned S3 metadata frame and returns the admitted byte count or a negative status. */
  readonly checkS3: (frame: Uint8Array) => number;
  /** Whether this module uses SIMD for XZ padding checks. */
  readonly xzSimd: boolean;
  /** Reads a verified buffered BinHex fork range. */
  readonly readBinHex: BinHexRead;
  /** Reads a buffered XAR member range and returns its checksum receipt. */
  readonly readXar: XarRead;
  /** Read an ordered batch from one stable, asynchronous source. */
  readonly readXarBatchAt: XarBatchReadSource;
  /** Inspect a verified buffered XAR TOC. */
  readonly indexXar: XarIndex;
  /** Reads one exact, buffered raw DEFLATE, zlib or gzip stream. */
  readonly readDeflate: DeflateRead;
  /** Writes one bounded DEFLATE stream using stored blocks. */
  readonly writeDeflate: DeflateWrite;
  /** Writes one bounded DEFLATE stream using fixed matches with stored fallback. */
  readonly writeFixedDeflate: DeflateWrite;
  /** Prepares one eight-block batch for the ordered browser Worker encoder. */
  readonly prepareDeflateBatch?: (
    source: Uint8Array,
    final: boolean,
    first: boolean,
  ) => readonly FixedCandidateType[];
  /** Prepares the first batch with the retained suffix of a preset zlib dictionary. */
  readonly prepareDeflateDictionaryBatch?: (
    source: Uint8Array,
    final: boolean,
    history: Uint8Array,
  ) => readonly FixedCandidateType[];
  /** Reads a verified range from a buffered XZ stream with one LZMA2 filter. */
  readonly readXz: (source: Uint8Array, offset: number, length: number) => Uint8Array<ArrayBuffer>;
  /** Advances a CRC-32 register over `bytes`, as `crc32` in `src/hash.ts` does. */
  readonly crc32: (bytes: Uint8Array, state?: number) => number;
  /** Opens a CRC-64/XZ check. */
  readonly createCrc64: () => Crc64Check;
  /** Opens a SHA-256 digest. */
  readonly createSha256: () => Sha256Digest;
  /** Open reusable match scratch when this artifact provides independent block encoding. */
  readonly createLz4BlockWriter?: () => WasmLz4BlockWriterType;
  /** Match one independent legacy block of up to 8 MiB without retaining the caller's ranges. */
  readonly createLegacyLz4BlockWriter?: () => WasmLz4BlockWriterType;
  /** Open block scratch with an owned copy of the preset suffix. */
  readonly createLz4DictionaryBlockWriter?: (history: Uint8Array) => WasmLz4BlockWriterType;
  /** The LZ4 block decoder and XXH32. */
  readonly lz4: Lz4Kernel;
  /** The BZip2 block phases. */
  readonly bzip: BzipKernel;
  /** Inverts and verifies an entropy-decoded BZip2 table in private Wasm memory. */
  readonly verifyBzipBlock?: VerifyBzipBlock;
  /** Prepares independent BZh1 blocks for an ordered writer Worker. */
  readonly createBzipBlockWriter?: CreateBzipBlockWriter;
  /** The LZMA symbol loop. */
  readonly lzma: LzmaKernel;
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
    if (code <= LZ4_STATUS_BASE - 1) throw blockError(LZ4_STATUS_BASE - code);
    if (code < 0) throw new TypeError(code === -1 ? "The kernel state is closed." : "opfs.wasm refused a range.");
    return code;
  };
  /**
   * Copies each input into module memory, makes room for `out` bytes, runs `call` with the pointers, and frees
   * every range. Views are made after every allocation, because an allocation can grow memory and detach them.
   */
  const call = <Type>(
    inputs: readonly Uint8Array[],
    out: number,
    run: (pointers: readonly number[], target: number) => Type,
  ): Type => {
    const sizes = [...inputs.map((bytes) => bytes.length), out];
    const pointers: number[] = [];
    try {
      for (const size of sizes) {
        const pointer = size === 0 ? 0 : exports.opfs_alloc(size);
        if (size > 0 && pointer === 0) throw new RangeError("opfs.wasm could not allocate memory.");
        pointers.push(pointer);
      }
      inputs.forEach((bytes, index) => {
        if (bytes.length) new Uint8Array(exports.memory.buffer, pointers[index]!, bytes.length).set(bytes);
      });
      return run(pointers.slice(0, inputs.length), pointers[inputs.length]!);
    } finally {
      pointers.forEach((pointer, index) => {
        if (pointer) exports.opfs_free(pointer, sizes[index]!);
      });
    }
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

  const bindDeflate = (
    open: NonNullable<ExportsType["opfs_deflate_open"]>,
    runDeflate: NonNullable<ExportsType["opfs_deflate_step"]>,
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
        return call([bytes], capacity + 8, ([source], target) => {
          const status = runDeflate(
            handle,
            source!,
            bytes.length,
            target,
            capacity,
            Number(finalInput),
            target + capacity,
          );
          if (status < 0) checkDeflateStatus(status);
          const memory = exports.memory.buffer;
          const view = new DataView(memory, target + capacity, 8);
          const read = view.getUint32(0, true);
          const written = view.getUint32(4, true);
          const name = deflateStep(status, read, written, bytes.length, capacity);
          return { read, bytes: new Uint8Array(memory, target, written).slice(), status: name };
        });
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

  const openDeflate = exports.opfs_deflate_open;
  const writeDeflate = exports.opfs_deflate_write_open;
  const openFixed = exports.opfs_deflate_fixed_open;
  const runDeflate = exports.opfs_deflate_step;
  const createDeflateDecoder: CreateDeflateDecoder | undefined = openDeflate && runDeflate &&
    ((format, limits) => bindDeflate(openDeflate, runDeflate, admitDeflateStream(format, limits)));
  const createGzipMembersDecoder: CreateGzipMembersDecoder | undefined =
    openDeflate && runDeflate && exports.opfs_deflate_gzip_members?.() === GZIP_MEMBERS
      ? (limits) => bindDeflate(openDeflate, runDeflate, admitGzipMembersStream(limits))
      : undefined;
  const openZlibDictionary = exports.opfs_zlib_dictionary_open;
  const createZlibDictionaryDecoder: CreateZlibDictionaryDecoder | undefined = openZlibDictionary && runDeflate &&
    ((dictionary, limits) => {
      const { id, suffix } = admitZlibDictionary(dictionary);
      return bindDeflate(
        (_mode, input, output, blocks) =>
          call([suffix], 0, ([address]) => openZlibDictionary(id, address!, suffix.length, input, output, blocks)),
        runDeflate,
        admitDeflateStream("deflate", limits),
      );
    });
  const writeZlibDictionary = exports.opfs_zlib_dictionary_write_open;
  const createZlibDictionaryEncoder: CreateZlibDictionaryEncoder | undefined = writeZlibDictionary && runDeflate &&
    ((dictionary, limits) => {
      const { id, suffix } = admitZlibDictionary(dictionary);
      return bindDeflate(
        (_mode, input, output, blocks) =>
          call([suffix], 0, ([address]) => writeZlibDictionary(id, address!, suffix.length, input, output, blocks)),
        runDeflate,
        admitZlibDictionaryEncodeStream(suffix.length, limits),
      );
    });
  const createDeflateEncoder: CreateDeflateEncoder | undefined = writeDeflate && runDeflate &&
    ((format, limits) => bindDeflate(writeDeflate, runDeflate, admitDeflateEncodeStream(format, limits)));

  const createFixedDeflateEncoder: CreateDeflateEncoder | undefined = openFixed && runDeflate &&
    ((format, limits) => bindDeflate(openFixed, runDeflate, admitDeflateEncodeStream(format, limits, true)));

  const prepare = exports.opfs_deflate_fixed_prepare;
  const prepareDictionary = exports.opfs_deflate_fixed_dictionary_prepare;
  function prepareBatch(source: Uint8Array, final: boolean, first: boolean, history?: Uint8Array) {
    live();
    if (
      !isBytes(source) || typeof first !== "boolean" ||
      (history !== undefined && (!isBytes(history) || history.length > 32768))
    ) throw new TypeError("Invalid DEFLATE batch input.");
    const bytes = toView(source);
    const count = fixedBatchBlocks(bytes.length, final);
    const capacity = count * (fixedCapacity(blockBytes) + 4);
    const flags = Number(final) | (Number(first) << 1);
    const suffix = history === undefined ? undefined : toView(history);
    return call(suffix ? [bytes, suffix] : [bytes], capacity, ([input, preset], out) => {
      const result = suffix
        ? prepareDictionary!(input!, bytes.length, flags, preset!, suffix.length, out, capacity)
        : prepare!(input!, bytes.length, flags, out, capacity);
      const written = fixedWritten(result, capacity);
      const packet = new Uint8Array(exports.memory.buffer, out, written).slice();
      return fixedRecords(packet, bytes.length, count);
    });
  }

  const dictionaryControl = exports.opfs_lz4_dictionary;
  const dictionaryFor = dictionaryControl &&
    ((handle: number) =>
      bindLz4Dictionary((op, bytes) =>
        call(bytes ? [bytes] : [], 0, ([source]) => dictionaryControl(handle, op, source ?? 0, bytes?.length ?? 0))
      ));
  const openFrame = exports.opfs_lz4_frame_open;
  const openLegacyFrame = exports.opfs_lz4_legacy_frame_open;
  const stepFrame = exports.opfs_lz4_frame_step;
  const offerFrame = exports.opfs_lz4_frame_offer;
  const bindLz4Frame = (handle: number, step: NonNullable<typeof stepFrame>, legacy: boolean) => {
    const { shut } = state(handle, 0);
    let closed = false;
    const frame = {
      ...(!legacy && dictionaryFor ? { dictionary: dictionaryFor(handle) } : {}),
      step(input: Uint8Array, capacity: number, final = false) {
        live();
        if (closed) throw new TypeError("The LZ4 frame is closed.");
        const bytes = admitLz4FrameStep(input, capacity, final);
        return call([bytes], capacity + lz4FrameReceiptBytes, ([pointer], target) => {
          const code = step(handle, pointer!, bytes.length, target, capacity, Number(final), target + capacity);
          const memory = exports.memory.buffer;
          const receipt = new Uint8Array(memory, target + capacity, lz4FrameReceiptBytes);
          return lz4FrameStep(
            code,
            receipt,
            bytes.length,
            capacity,
            (length) => new Uint8Array(memory, target, length).slice(),
            legacy,
          );
        });
      },
      ...(offerFrame
        ? {
          offer(input: Uint8Array, capacity: number, final: boolean, grant?: number) {
            live();
            if (closed) throw new TypeError("The LZ4 frame is closed.");
            const bytes = admitLz4FrameStep(input, capacity, final);
            const admitted = admitLz4Grant(grant, legacy ? LZ4_LEGACY_BLOCK_BYTES : undefined);
            return call([bytes], capacity + lz4FrameOfferBytes, ([pointer], target) => {
              const code = offerFrame(
                handle,
                pointer!,
                bytes.length,
                target,
                capacity,
                Number(final),
                admitted,
                target + capacity,
              );
              const memory = exports.memory.buffer;
              const receipt = new Uint8Array(memory, target + capacity, lz4FrameOfferBytes);
              return lz4FrameOffer(code, receipt, bytes.length, capacity, (length) =>
                new Uint8Array(memory, target, length).slice(), legacy);
            });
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

  const openSequence = exports.opfs_lz4_sequence_open;
  const offerSequence = exports.opfs_lz4_sequence_offer;
  const openMixedSequence = exports.opfs_lz4_mixed_sequence_open;
  const offerMixedSequence = exports.opfs_lz4_mixed_sequence_offer;
  const createLz4SequenceSession: CreateLz4SequenceSession | undefined =
    ((openSequence && offerSequence) || (openMixedSequence && offerMixedSequence)) && ((limits) => {
      const mixed = limits?.allowLegacy === true;
      const open = mixed ? openMixedSequence : openSequence;
      const offer = mixed ? offerMixedSequence : offerSequence;
      if (!open || !offer) throw new TypeError("The backend does not support the requested LZ4 sequence profile.");
      const receiptBytes = mixed ? lz4MixedSequenceOfferBytes : lz4SequenceOfferBytes;
      live();
      const handle = open(...admitLz4Sequence(limits)) >>> 0;
      const { shut } = state(handle, 0);
      let closed = false;
      const sequence: ReturnType<CreateLz4SequenceSession> = {
        ...(dictionaryFor ? { dictionary: dictionaryFor(handle) } : {}),
        offer(input, capacity, final, grant) {
          live();
          if (closed) throw new TypeError("The LZ4 sequence is closed.");
          const bytes = admitLz4FrameStep(input, capacity, final);
          const admitted = admitLz4Grant(grant, mixed ? LZ4_LEGACY_BLOCK_BYTES : undefined);
          return call([bytes], capacity + receiptBytes, ([pointer], target) => {
            const code = offer(
              handle,
              pointer!,
              bytes.length,
              target,
              capacity,
              Number(final),
              admitted,
              target + capacity,
            );
            const memory = exports.memory.buffer;
            const receipt = new Uint8Array(memory, target + capacity, receiptBytes);
            return lz4SequenceOffer(
              code,
              receipt,
              bytes.length,
              capacity,
              (written) => new Uint8Array(memory, target, written).slice(),
              mixed,
            );
          });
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

  const openLz4BlockWriter = exports.opfs_lz4_encode_open;
  const encodeLz4Block = exports.opfs_lz4_encode;
  function bindLz4BlockWriter(
    handle: number,
    encode: NonNullable<typeof encodeLz4Block>,
    legacy = false,
  ): WasmLz4BlockWriterType {
    const { shut } = state(handle, 0);
    let closed = false;
    const encodeHistory = legacy ? undefined : exports.opfs_lz4_encode_history;
    const maximum = legacy ? LZ4_LEGACY_BLOCK_BYTES : LZ4_BLOCK_MAXIMUM;
    function block(source: Uint8Array, destination: Uint8Array, history?: Uint8Array) {
      live();
      if (closed) throw new TypeError("The LZ4 block writer is closed.");
      if (
        !isBytes(source) || !isBytes(destination) || source.length < 13 ||
        source.length > maximum || destination.length > maximum
      ) {
        throw new RangeError("Invalid LZ4 encode block spans.");
      }
      const previous = history === undefined ? undefined : lz4DictionarySuffix(history);
      return call(previous ? [source, previous] : [source], destination.length, ([pointer, preset], target) => {
        const memory = exports.memory.buffer;
        // Initialize the output range before Rust borrows it as a byte slice.
        const output = new Uint8Array(memory, target, destination.length);
        output.fill(0);
        const written = status(
          previous
            ? encodeHistory!(handle, pointer!, source.length, target, output.length, preset!, previous.length)
            : encode(handle, pointer!, source.length, target, output.length),
        );
        if (written >= source.length || written > output.length) throw new TypeError("Invalid LZ4 block extent.");
        if (written) destination.set(output.subarray(0, written));
        return written;
      });
    }
    const writer: WasmLz4BlockWriterType = {
      encode: (source, destination) => block(source, destination),
      ...(encodeHistory
        ? {
          encodeWithHistory: (source: Uint8Array, destination: Uint8Array, history: Uint8Array) =>
            block(source, destination, history),
        }
        : {}),
      [Symbol.dispose]() {
        closed = true;
        collected.unregister(writer);
        shut();
      },
    };
    collected.register(writer, handle, writer);
    return writer;
  }
  const createLz4BlockWriter = openLz4BlockWriter && encodeLz4Block && (() => {
    live();
    return bindLz4BlockWriter(openLz4BlockWriter() >>> 0, encodeLz4Block);
  });
  const encodeLegacyBlock = exports.opfs_lz4_legacy_encode;
  const createLegacyLz4BlockWriter = openLz4BlockWriter && encodeLegacyBlock && (() => {
    live();
    return bindLz4BlockWriter(openLz4BlockWriter() >>> 0, encodeLegacyBlock, true);
  });
  const openLz4DictionaryBlock = exports.opfs_lz4_encode_dictionary_open;
  const createLz4DictionaryBlockWriter = openLz4DictionaryBlock && encodeLz4Block && ((history: Uint8Array) => {
    live();
    const bytes = lz4DictionarySuffix(history);
    const handle = call([bytes], 0, ([ptr]) => openLz4DictionaryBlock(ptr!, bytes.length) >>> 0);
    return bindLz4BlockWriter(handle, encodeLz4Block);
  });

  const verifyBzip = exports.opfs_bzip_verify_block;
  const verifyBzipBlock: VerifyBzipBlock | undefined = verifyBzip &&
    ((table, position, origin, frequencies, maxSteps, maxDecoded) => {
      live();
      if (
        !(table instanceof Uint32Array) || !Number.isInteger(position) || position < 1 ||
        position > Math.min(table.length, 900000) || !Number.isInteger(origin) || origin < 0 || origin >= position ||
        !(frequencies instanceof Uint32Array) || frequencies.length !== 256 ||
        !Number.isInteger(maxSteps) || maxSteps < 0 || maxSteps > 1024 * 1024 * 1024 ||
        !Number.isSafeInteger(maxDecoded) || maxDecoded < 0
      ) throw new TypeError("Invalid BZip2 Wasm verification input.");
      const target = new Uint8Array(table.buffer, table.byteOffset, position * Uint32Array.BYTES_PER_ELEMENT);
      const counts = new Uint8Array(frequencies.buffer, frequencies.byteOffset, frequencies.byteLength);
      return call([target, counts], 12, ([offset, buckets], receipt) => {
        const code = verifyBzip(
          offset!,
          position,
          origin,
          buckets!,
          maxSteps,
          Math.min(maxDecoded, 52 * position),
          receipt,
        );
        if (code < BZIP_STATUS_BASE) throw bzipKernelError(code);
        if (code !== 0) throw new TypeError("BZip2 Wasm refused the verification spans.");
        const memory = exports.memory.buffer;
        const result = readBzipVerification(new DataView(memory, receipt, 12), position, maxSteps, maxDecoded);
        target.set(new Uint8Array(memory, offset!, target.length));
        return result;
      });
    });
  const openBzipStream = exports.opfs_bzip_stream_open;
  const stepBzipStream = exports.opfs_bzip_stream_step;
  const createBzipStreamSession: CreateBzipStreamSession | undefined = openBzipStream && stepBzipStream &&
    ((limits) => {
      live();
      const handle = call([packBzipLimits(limits)], 0, ([pointer]) => openBzipStream(pointer!)) >>> 0;
      if (!handle) throw bzipStreamOpenError();
      const { shut } = state(handle, 0);
      let closed = false;
      const stream: ReturnType<CreateBzipStreamSession> = {
        step(input, capacity, final) {
          live();
          if (closed) throw new TypeError("The BZip2 stream is closed.");
          const bytes = admitBzipStep(input, capacity, final);
          return call([bytes], capacity + bzipReceiptBytes, ([pointer], target) => {
            const code = stepBzipStream(
              handle,
              pointer!,
              bytes.length,
              target,
              capacity,
              Number(final),
              target + capacity,
            );
            const memory = exports.memory.buffer;
            const receipt = new Uint8Array(memory, target + capacity, bzipReceiptBytes);
            return bzipStreamStep(
              code,
              receipt,
              bytes.length,
              capacity,
              final,
              (written) => new Uint8Array(memory, target, written).slice(),
            );
          });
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

  const openPreparation = exports.opfs_bzip_prepare_open;
  const prepareBlock = exports.opfs_bzip_prepare_block;
  const createBzipBlockWriter: CreateBzipBlockWriter | undefined = openPreparation && prepareBlock &&
    ((maximum) => {
      live();
      if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 65536) {
        throw new RangeError("Invalid BZip2 maximum plaintext block.");
      }
      const handle = openPreparation(maximum) >>> 0;
      if (!handle) throw bzipStreamOpenError();
      const { shut } = state(handle, 0);
      let closed = false;
      const slot: ReturnType<CreateBzipBlockWriter> = {
        prepare(input, maxSteps) {
          live();
          if (closed) throw new TypeError("The BZip2 Wasm preparation slot is closed.");
          const bytes = admitBzipStep(input, 0, true);
          if (!bytes.length || bytes.length > maximum || !Number.isSafeInteger(maxSteps) || maxSteps < 0) {
            throw new RangeError("Invalid BZip2 preparation extent or work grant.");
          }
          const capacity = bzipBlockRecordBytes(bytes.length);
          return call([bytes], capacity, ([pointer], target) => {
            const code = prepareBlock(handle, pointer!, bytes.length, target, capacity, BigInt(maxSteps));
            if (code === -10) throw new FormatError("budget-exceeded", "BZip2 encoder step limit exceeded.");
            if (code < 1 || code > capacity) throw new TypeError("The Wasm kernel refused the BZip2 block.");
            const record = new Uint8Array(exports.memory.buffer, target, code);
            return readBzipPreparedBlock(record, bytes.length, maxSteps);
          });
        },
        [Symbol.dispose]() {
          closed = true;
          collected.unregister(slot);
          shut();
        },
      };
      collected.register(slot, handle, slot);
      return slot;
    });

  const openBzipWriter = exports.opfs_bzip_write_open;
  const stepBzipWriter = exports.opfs_bzip_write_step;
  const createBzipWriter: CreateBzipWriter | undefined = openBzipWriter && stepBzipWriter &&
    ((limits) => {
      live();
      const handle = call([packBzipWriterLimits(limits)], 0, ([pointer]) => openBzipWriter(pointer!)) >>> 0;
      if (!handle) throw bzipStreamOpenError();
      const { shut } = state(handle, 0);
      const outputChunkBytes = limits.outputChunkBytes;
      let closed = false;
      const writer: ReturnType<CreateBzipWriter> = {
        step(input, capacity, final) {
          live();
          if (closed) throw new TypeError("The BZip2 writer is closed.");
          if (capacity > outputChunkBytes) throw new RangeError("BZip2 output exceeds the admitted span.");
          const bytes = admitBzipStep(input, capacity, final);
          return call([bytes], capacity + bzipReceiptBytes, ([pointer], target) => {
            const code = stepBzipWriter(
              handle,
              pointer!,
              bytes.length,
              target,
              capacity,
              Number(final),
              target + capacity,
            );
            // The first nonempty write can grow linear memory. Obtain the views
            // after stepping, and keep only the verified copy beyond this call.
            const memory = exports.memory.buffer;
            const receipt = new Uint8Array(memory, target + capacity, bzipReceiptBytes);
            return bzipWriteStep(
              code,
              receipt,
              bytes.length,
              capacity,
              final,
              (written) => new Uint8Array(memory, target, written).slice(),
            );
          });
        },
        [Symbol.dispose]() {
          closed = true;
          collected.unregister(writer);
          shut();
        },
      };
      collected.register(writer, handle, writer);
      return writer;
    });

  const openLz4Writer = exports.opfs_lz4_write_open;
  const stepLz4Writer = exports.opfs_lz4_write_step;
  const bindLz4Writer = (handle: number, step: NonNullable<typeof stepLz4Writer>): ReturnType<CreateLz4Writer> => {
    const { shut } = state(handle, 0);
    let closed = false;
    const writer: ReturnType<CreateLz4Writer> = {
      step(input, capacity, final) {
        live();
        if (closed) throw new TypeError("The LZ4 writer is closed.");
        const bytes = admitLz4FrameStep(input, capacity, final);
        return call([bytes], capacity + lz4WriteReceiptBytes, ([pointer], target) => {
          const code = step(
            handle,
            pointer!,
            bytes.length,
            target,
            capacity,
            Number(final),
            target + capacity,
          );
          const memory = exports.memory.buffer;
          const receipt = new Uint8Array(memory, target + capacity, lz4WriteReceiptBytes);
          return lz4WriteStep(
            code,
            receipt,
            bytes.length,
            capacity,
            (written) => new Uint8Array(memory, target, written).slice(),
          );
        });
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
    return bindLz4Writer(openLz4Writer(...admitLz4Writer(limits)) >>> 0, stepLz4Writer);
  });
  const openLegacyWriter = exports.opfs_lz4_legacy_write_open;
  const createLegacyLz4Writer: CreateLegacyLz4Writer | undefined = openLegacyWriter && stepLz4Writer && ((limits) => {
    live();
    return bindLz4Writer(openLegacyWriter(...admitLegacyLz4Writer(limits)) >>> 0, stepLz4Writer);
  });
  const openLz4Dictionary = exports.opfs_lz4_write_dictionary_open;
  const createLz4DictionaryWriter: CreateLz4DictionaryWriter | undefined = openLz4Dictionary && stepLz4Writer &&
    ((limits, dictionary, workers) => {
      live();
      if (workers !== undefined) throw new TypeError("The Wasm LZ4 writer runs without native threads.");
      const preset = admitLz4DictionaryWriter(limits, dictionary);
      const handle = call(
        [preset.bytes],
        0,
        ([pointer]) => openLz4Dictionary(...preset.limits, pointer!, preset.bytes.length, 0) >>> 0,
      );
      return bindLz4Writer(handle, stepLz4Writer);
    });

  return {
    backend: "wasm",
    ...(createLz4FrameDecoder ? { createLz4FrameDecoder } : {}),
    ...(createLegacyLz4FrameDecoder ? { createLegacyLz4FrameDecoder } : {}),
    ...(createLegacyLz4Writer ? { createLegacyLz4Writer } : {}),
    ...(createBzipStreamSession ? { createBzipStreamSession } : {}),
    ...(createBzipWriter ? { createBzipWriter } : {}),
    ...(verifyBzipBlock ? { verifyBzipBlock } : {}),
    ...(createBzipBlockWriter ? { createBzipBlockWriter } : {}),
    ...(createLz4SequenceSession ? { createLz4SequenceSession } : {}),
    ...(createLz4Writer ? { createLz4Writer } : {}),
    ...(createLz4DictionaryWriter ? { createLz4DictionaryWriter } : {}),
    ...(createLz4BlockWriter ? { createLz4BlockWriter } : {}),
    ...(createLegacyLz4BlockWriter ? { createLegacyLz4BlockWriter } : {}),
    ...(createLz4DictionaryBlockWriter ? { createLz4DictionaryBlockWriter } : {}),
    ...(prepare
      ? {
        prepareDeflateBatch: (source: Uint8Array, final: boolean, first: boolean) => prepareBatch(source, final, first),
      }
      : {}),
    ...(prepareDictionary
      ? {
        prepareDeflateDictionaryBatch: (source: Uint8Array, final: boolean, history: Uint8Array) =>
          prepareBatch(source, final, true, history),
      }
      : {}),
    ...(createDeflateDecoder ? { createDeflateDecoder } : {}),
    ...(createGzipMembersDecoder ? { createGzipMembersDecoder } : {}),
    ...(createZlibDictionaryDecoder ? { createZlibDictionaryDecoder } : {}),
    ...(createZlibDictionaryEncoder ? { createZlibDictionaryEncoder } : {}),
    ...(createDeflateEncoder ? { createDeflateEncoder } : {}),
    ...(createFixedDeflateEncoder ? { createFixedDeflateEncoder } : {}),
    ...(exports.opfs_s3_plan_upload
      ? {
        planS3Multipart(frame, result) {
          live();
          if (frame.length !== 27 || result.length !== 12) return -28;
          return call([frame], 12, ([input], output) => {
            const status = exports.opfs_s3_plan_upload!(input!, frame.length, output);
            if (status === 0) result.set(new Uint8Array(exports.memory.buffer, output, 12));
            return status;
          });
        },
      }
      : {}),
    checkS3(frame) {
      live();
      const check = exports.opfs_s3_check;
      if (!check) throw new TypeError("This Wasm build does not expose S3.");
      if (frame.length > 2048) return -23;
      return call([frame], 0, ([input]) => check(input!, frame.length));
    },
    xzSimd: exports.opfs_xz_simd?.() === 1,
    readDeflate(source, format, length) {
      live();
      const read = exports.opfs_deflate_read;
      if (!read) throw new TypeError("This Wasm build does not expose DEFLATE.");
      const { bytes, mode } = admitDeflate(source, format, length);
      return call([bytes], length, ([input], out) => {
        checkDeflateStatus(read(input!, bytes.length, mode, out, length));
        return new Uint8Array(exports.memory.buffer, out, length).slice();
      });
    },
    writeDeflate(source, format, maxOutputBytes) {
      live();
      const write = exports.opfs_deflate_write;
      if (!write) throw new TypeError("This Wasm build does not expose DEFLATE writing.");
      const { bytes, mode, length } = admitDeflateWrite(source, format, maxOutputBytes);
      return call([bytes], length, ([input], out) => {
        checkDeflateStatus(write(input!, bytes.length, mode, out, length));
        return new Uint8Array(exports.memory.buffer, out, length).slice();
      });
    },
    writeFixedDeflate(source, format, maxOutputBytes) {
      live();
      const write = exports.opfs_deflate_fixed_write;
      if (!write) throw new TypeError("This Wasm build does not expose fixed DEFLATE writing.");
      const { bytes, mode, length } = admitDeflateWrite(source, format, maxOutputBytes, true);
      return call([bytes], length, ([input], out) => {
        const written = fixedWritten(write(input!, bytes.length, mode, out, length), length);
        return new Uint8Array(exports.memory.buffer, out, written).slice();
      });
    },
    readBinHex(source, fork, offset, length, options) {
      live();
      const read = exports.opfs_binhex_read;
      if (!read) throw new TypeError("This Wasm build does not expose BinHex.");
      const { bytes, flags } = admitBinHex(source, fork, offset, length, options);
      return call([bytes], length, ([input], out) => {
        const evidence = binHexEvidence(read(input!, bytes.length, offset, flags, out, length));
        return { bytes: new Uint8Array(exports.memory.buffer, out, length).slice(), ...evidence };
      });
    },
    indexXar(archive) {
      live();
      const index = exports.opfs_xar_index;
      if (!index) throw new TypeError("This Wasm build does not expose XAR indexing.");
      const bytes = admitXarIndex(archive);
      return call([bytes], 0, ([input]) => {
        const size = xarIndexSize(index(input!, bytes.length, 0, 0));
        return call([], size, (_, out) => {
          if (xarIndexSize(index(input!, bytes.length, out, size)) !== size) {
            throw new TypeError("XAR index width changed between calls.");
          }
          return xarIndex(new Uint8Array(exports.memory.buffer, out, size));
        });
      });
    },
    async readXarBatchAt(source, items, options) {
      live();
      const {
        opfs_xar_batch_header: header,
        opfs_xar_batch_open: openBatch,
        opfs_xar_batch_next: next,
        opfs_xar_batch_offer: offer,
        opfs_xar_batch_result: result,
      } = exports;
      if (!header || !openBatch || !next || !offer || !result) {
        throw new TypeError("This Wasm build does not expose positional XAR batches.");
      }
      const { request, flags, capacity, lengths } = packXarBatch(items, options);
      const { size, stability } = source;
      const read = source.read.bind(source);
      const signal = options?.signal;
      const readOptions = signal ? { signal } : undefined;
      const guard = () => {
        live();
        signal?.throwIfAborted();
      };
      if (!["immutable", "provider", "caller"].includes(stability ?? "")) {
        throw new TypeError("XAR positional Wasm batches require a stable source.");
      }
      const fetchRange = async (offset: number, width: number) => {
        assertExtent(size, offset, width);
        const bytes = new Uint8Array(width);
        for (let at = 0; at < width; at += 65536) {
          guard();
          const length = Math.min(65536, width - at);
          const span = await read(offset + at, length, readOptions);
          guard();
          if (!isBytes(span) || span.byteLength !== length) {
            throw new RangeError("XAR source returned a short or oversized span.");
          }
          bytes.set(span, at);
        }
        return bytes;
      };
      const prefix = await fetchRange(0, 28);
      guard();
      const tocLength = call([prefix], 0, ([input]) => {
        const width = header(input!, BigInt(size));
        if (width < 0) checkXarStatus(width);
        return width;
      });
      const toc = await fetchRange(28, tocLength);
      guard();
      const handle = call([prefix, toc, request], 4, ([prefixAt, tocAt, requestAt], out) => {
        checkXarStatus(openBatch(BigInt(size), prefixAt!, tocAt!, tocLength, requestAt!, request.length, flags, out));
        return new DataView(exports.memory.buffer, out, 4).getUint32(0, true);
      });
      open.add(handle);
      try {
        // No view into linear memory survives an allocation or an asynchronous source read.
        while (true) {
          guard();
          const range = call([], 12, (_, out) => {
            const code = next(handle, out);
            if (code < 0) checkXarStatus(code);
            if (code === 0) return undefined;
            const view = new DataView(exports.memory.buffer, out, 12);
            return { offset: Number(view.getBigUint64(0, true)), width: view.getUint32(8, true) };
          });
          if (!range) break;
          const bytes = await fetchRange(range.offset, range.width);
          guard();
          call([bytes], 0, ([input]) => checkXarStatus(offer(handle, input!, bytes.length)));
        }
        return call([], capacity, (_, out) => {
          checkXarStatus(result(handle, out, capacity));
          return xarBatchSelections(new Uint8Array(exports.memory.buffer, out, capacity), lengths, capacity);
        });
      } finally {
        if (open.delete(handle)) exports.opfs_close(handle);
      }
    },
    readXar(archive, path, offset, length, options) {
      live();
      const read = exports.opfs_xar_read;
      if (!read) throw new TypeError("This Wasm build does not expose XAR.");
      const { bytes, key } = admitXar(archive, path, offset, length);
      return call([bytes, key], length + xarReceiptBytes, ([input, name], out) => {
        const record = out + length;
        const status = read(
          input!,
          bytes.length,
          name!,
          key.length,
          BigInt(offset),
          out,
          length,
          Number(options?.verify === false),
          record,
        );
        checkXarStatus(status);
        const memory = exports.memory.buffer;
        return xarSelection(
          status,
          new Uint8Array(memory, record, xarReceiptBytes),
          new Uint8Array(memory, out, length).slice(),
        );
      });
    },
    readXz(source, offset, length) {
      live();
      const read = exports.opfs_xz_read;
      if (!read) throw new TypeError("This Wasm build does not expose XZ.");
      const bytes = admitXz(source, offset, length);
      return call([bytes], length, ([input], out) => {
        checkXzStatus(read(input!, bytes.length, BigInt(offset), out, length));
        return new Uint8Array(exports.memory.buffer, out, length).slice();
      });
    },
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
    lz4: {
      measure(block, history, maximum) {
        live();
        return call(
          [block],
          0,
          ([pointer]) => status(exports.opfs_lz4_measure(pointer!, block.length, history, maximum)),
        );
      },
      decode(block, history, length) {
        live();
        return call([block, history], length, ([pointer, previous], out) => {
          status(exports.opfs_lz4_decode(pointer!, block.length, previous!, history.length, out, length));
          return length ? new Uint8Array(exports.memory.buffer, out, length).slice() : new Uint8Array(0);
        });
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
        const handle = exports.opfs_xxh32_open();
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
        const handle = exports.opfs_bzip_open(blockBytes);
        const { shut } = state(handle, 0);
        let closed = false;
        const alive = () => {
          live();
          if (closed) throw new TypeError("The kernel state is closed.");
        };
        const bzip = {
          start(alphabet: Uint8Array, selectors: Uint8Array, lengths: Uint8Array, trees: number, origin: number) {
            alive();
            const code = call([alphabet, selectors, lengths], 0, ([a, s, l]) =>
              exports.opfs_bzip_start(
                handle,
                a!,
                alphabet.length,
                s!,
                selectors.length,
                l!,
                lengths.length,
                trees,
                origin,
              ));
            if (code === -2) throw new TypeError("The BZip2 block shapes disagree.");
            status(code);
          },
          run(op: number, window: Uint8Array, bit: number, numbers: Float64Array, out?: Uint8Array) {
            alive();
            // The numbers and the output are copied in and back on every call, so an emit that yields keeps its bytes.
            const raw = new Uint8Array(numbers.buffer, numbers.byteOffset, 72);
            const target = out ?? new Uint8Array(0);
            return call([window, target, raw], 0, ([w, o, n]) => {
              const code = exports.opfs_bzip_run(handle, op, w!, window.length, bit, o!, target.length, n!);
              if (code === -1 || code === -2) status(code);
              raw.set(new Uint8Array(exports.memory.buffer, n!, 72));
              if (target.length) target.set(new Uint8Array(exports.memory.buffer, o!, target.length));
              return code;
            });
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
        const handle = exports.opfs_lzma_open(dictionaryBytes);
        const { shut } = state(handle, 0);
        let closed = false;
        const lzma = {
          call(op: number, window: Uint8Array, numbers: Float64Array, out?: Uint8Array) {
            live();
            if (closed) throw new TypeError("The kernel state is closed.");
            const raw = new Uint8Array(numbers.buffer, numbers.byteOffset, 160);
            const space = out?.length ?? 0;
            // The output is not copied in: a run only writes it. Only the bytes it wrote are copied back.
            return call([window, raw], space, ([w, n], o) => {
              const code = exports.opfs_lzma_call(handle, op, w!, window.length, o, space, n!);
              if (code === -1 || code === -2) status(code);
              raw.set(new Uint8Array(exports.memory.buffer, n!, 160));
              const written = numbers[9]!;
              if (out && written) out.set(new Uint8Array(exports.memory.buffer, o, written));
              return code;
            });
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
      disposed = true;
      for (const handle of open) exports.opfs_close(handle);
      open.clear();
    },
  };
}
