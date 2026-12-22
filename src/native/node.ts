/**
 * Checksum and digest kernels in the `@okikio/opfs-native` Node-API addon, for Node.js, Bun and Deno.
 *
 * This module never imports the addon. The caller installs `@okikio/opfs-native`, imports it, and passes it in, the
 * same way `createNodeAgeAead()` takes `node:crypto`:
 *
 * ```ts ignore
 * import addon from "@okikio/opfs-native";
 * import { createNodeNative } from "@okikio/opfs/native/node";
 *
 * const native = createNodeNative(addon);
 * ```
 *
 * The addon borrows each input for the call and returns new buffers. Deno loads Node-API addons only from a
 * `node_modules` folder, and the addon has the access of the process that loads it.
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
  bzipStreamOpenError,
  bzipStreamStep,
  bzipWriteStep,
  type CreateBzipStreamSession,
  type CreateBzipThreadedWriter,
  type CreateBzipWriter,
  packBzipLimits,
  packBzipWriterLimits,
  type ReadBzipParallel,
  type WriteBzipParallel,
} from "./bzip.ts";
import { isBytes, toRequestBytes } from "../bytes.ts";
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
  type XarRead,
  type XarReadAt,
  xarSelection,
  xarSourceAt,
  type XarSourceAtType,
  xarTarget,
} from "./xar.ts";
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
  lz4FrameStep,
  lz4ParallelFrame,
  lz4ParallelWrite,
  lz4SequenceOffer,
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
} from "./types.ts";
import type { NodeAddon, NodeBzipSessionType, NodeLz4WriterType } from "./node/types.ts";

export type { NodeAddon, NodeBzipSessionType, NodeLz4WriterType, NodeStepType } from "./node/types.ts";
export type {
  Lz4DictionaryWriteArgs,
  Lz4FrameLimitsArgs,
  Lz4LegacyWriteArgs,
  Lz4SequenceLimitsArgs,
  Lz4WriteArgs,
} from "./lz4.ts";
export type { BinHexRead } from "./binhex.ts";
export type { XarBatchRead, XarBatchReadAt, XarIndex, XarIndexAt, XarRead, XarReadAt } from "./xar.ts";
export type { DeflateRead, DeflateWrite } from "./deflate.ts";

/** The protocol version of `crates/node` that this adapter speaks. */
export const NODE_ABI_VERSION = 1;

/** Kernels in a loaded Node-API addon. */
export interface NodeNative extends Native {
  /** Where the kernels run. */
  readonly backend: "node";
  /** Validates a versioned S3 metadata frame and returns the admitted byte count or a negative status. */
  readonly checkS3: (frame: Uint8Array) => number;
  /** Reads a verified buffered BinHex fork range. */
  readonly readBinHex: BinHexRead;
  /** Reads a buffered XAR member range and returns its checksum receipt. */
  readonly readXar: XarRead;
  /** Read an ordered batch using a thread-enabled addon. */
  readonly readXarBatch: XarBatchRead;
  /** Read an ordered batch through one synchronous positional source. */
  readonly readXarBatchAt: XarBatchReadAt;
  /** Inspect a verified buffered XAR TOC. */
  readonly indexXar: XarIndex;
  /** Inspect an archive through a synchronous positional source. */
  readonly indexXarAt: XarIndexAt;
  /** Read a verified member range through a synchronous positional source. */
  readonly readXarAt: XarReadAt;
  /** Reads one exact, buffered raw DEFLATE, zlib or gzip stream. */
  readonly readDeflate: DeflateRead;
  /** Writes one bounded DEFLATE stream using stored blocks. */
  readonly writeDeflate: DeflateWrite;
  /** Writes one bounded DEFLATE stream using fixed matches with stored fallback. */
  readonly writeFixedDeflate: DeflateWrite;
  /** Reads a verified range from a buffered XZ stream. */
  readonly readXz: (source: Uint8Array, offset: number, length: number) => Uint8Array;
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

/** Map only the write statuses owned by the addon. Preserve other host errors. */
function deflateWriteResult(write: () => Uint8Array): Uint8Array {
  try {
    return write();
  } catch (error) {
    if (error instanceof Error) {
      const status = /^DEFLATE write failed \((-\d+)\)$/.exec(error.message)?.[1];
      if (status) checkDeflateStatus(Number(status));
    }
    throw error;
  }
}

/** Throws the TypeScript kernel's error for an addon status. */
function check(status: number): number {
  if (status <= LZ4_STATUS_BASE - 1) throw blockError(LZ4_STATUS_BASE - status);
  return status;
}

/** Wraps a loaded `@okikio/opfs-native` addon. Throws when its protocol version differs. */
/** Keep the original thrown value in JavaScript until native code has dropped its output. */
function withXarSource<T>(
  source: XarSourceAtType,
  run: (size: number, read: (offset: number, length: number) => ArrayBuffer | null) => T,
): T {
  const { size, read } = xarSourceAt(source);
  let failure: { reason: unknown } | undefined;
  const result = run(size, (offset, length) => {
    try {
      return new Uint8Array(read(offset, length)).buffer;
    } catch (reason) {
      failure = { reason };
      return null;
    }
  });
  if (failure) throw failure.reason;
  return result;
}

/** A positional call returns an archive status separately from JavaScript exceptions. */
function xarAtValue<T>(value: T | number): T {
  if (typeof value === "number") {
    checkXarStatus(value);
    throw new Error("XAR positional binding returned success without bytes.");
  }
  return value;
}

/** Adapt an already loaded Node-API addon to the portable native capability interface. */
export function createNodeNative(addon: NodeAddon): NodeNative {
  if (addon.ABI_VERSION !== NODE_ABI_VERSION) {
    throw new TypeError(`The addon speaks protocol ${addon.ABI_VERSION}; this adapter needs ${NODE_ABI_VERSION}.`);
  }
  const bindDeflate = (
    stream: InstanceType<NonNullable<NodeAddon["DeflateStream"]>>,
  ): ReturnType<CreateDeflateDecoder> => {
    let closed = false;
    return {
      step(input, capacity, finalInput = false) {
        if (closed) throw new TypeError("The DEFLATE stream is closed.");
        const bytes = admitDeflateStep(input, capacity, finalInput);
        try {
          const result = stream.step(toRequestBytes(bytes), capacity, finalInput);
          const status = deflateStep(result.status, result.read, result.bytes.length, bytes.length, capacity);
          return { read: result.read, bytes: result.bytes, status };
        } catch (error) {
          if (error instanceof Error) {
            const status = /^DEFLATE stream failed \((-\d+)\)$/.exec(error.message)?.[1];
            if (status) checkDeflateStatus(Number(status));
          }
          throw error;
        }
      },
      [Symbol.dispose]() {
        if (closed) return;
        closed = true;
        stream.close();
      },
    };
  };

  const Decoder = addon.DeflateStream;
  const Encoder = addon.DeflateEncoder;
  const createDeflateDecoder: CreateDeflateDecoder | undefined = Decoder &&
    ((format, limits) => bindDeflate(new Decoder(...admitDeflateStream(format, limits))));
  const createGzipMembersDecoder: CreateGzipMembersDecoder | undefined =
    Decoder && addon.DEFLATE_GZIP_MEMBERS === GZIP_MEMBERS
      ? (limits) => bindDeflate(new Decoder(...admitGzipMembersStream(limits)))
      : undefined;
  const openZlibDictionary = addon.createZlibDictionaryDecoder?.bind(addon);
  const createZlibDictionaryDecoder: CreateZlibDictionaryDecoder | undefined = openZlibDictionary &&
    ((dictionary, limits) => {
      const { id, suffix } = admitZlibDictionary(dictionary);
      const [, input, output, blocks] = admitDeflateStream("deflate", limits);
      return bindDeflate(openZlibDictionary(id, toRequestBytes(suffix), input, output, blocks));
    });
  const writeZlibDictionary = addon.createZlibDictionaryEncoder?.bind(addon);
  const createZlibDictionaryEncoder: CreateZlibDictionaryEncoder | undefined = writeZlibDictionary &&
    ((dictionary, limits) => {
      const { id, suffix } = admitZlibDictionary(dictionary);
      const [, input, output, blocks] = admitZlibDictionaryEncodeStream(suffix.length, limits);
      return bindDeflate(writeZlibDictionary(id, toRequestBytes(suffix), input, output, blocks));
    });
  const createDeflateEncoder: CreateDeflateEncoder | undefined = Encoder &&
    ((format, limits) => bindDeflate(new Encoder(...admitDeflateEncodeStream(format, limits))));

  const createFixedDeflateEncoder: CreateDeflateEncoder | undefined = Encoder && addon.deflateFixedWrite &&
    ((format, limits) => bindDeflate(new Encoder(...admitDeflateEncodeStream(format, limits, true), true)));
  function write(source: Uint8Array, format: Parameters<DeflateWrite>[1], limit: number | undefined, fixed: boolean) {
    const encode = fixed ? addon.deflateFixedWrite : addon.deflateWrite;
    if (!encode) throw new TypeError("This addon build does not expose the requested DEFLATE writer.");
    const { bytes, mode, length } = admitDeflateWrite(source, format, limit, fixed);
    return deflateWriteResult(() => encode.call(addon, toRequestBytes(bytes), mode, length));
  }

  const parallel = addon.deflateFixedWriteParallel;
  const writeFixedDeflateParallel: DeflateParallelWrite | undefined = parallel &&
    ((source, format, workers, maxOutputBytes) => {
      admitDeflateWorkers(workers);
      const { bytes, mode, length } = admitDeflateWrite(source, format, maxOutputBytes, true);
      const input = toRequestBytes(bytes);
      const output = deflateWriteResult(() =>
        parallel.call(addon, input.buffer, input.byteOffset, input.byteLength, mode, length, workers)
      );
      fixedWritten(output.byteLength, length);
      return output;
    });

  const parallelDictionary = addon.deflateFixedDictionaryWriteParallel;
  const writeZlibDictionaryParallel: ZlibDictionaryParallelWrite | undefined = parallelDictionary &&
    ((source, dictionary, workers, maxOutputBytes) => {
      const { bytes, id, history, length } = admitZlibDictionaryParallel(source, dictionary, workers, maxOutputBytes);
      const input = toRequestBytes(bytes);
      const result = deflateWriteResult(() =>
        parallelDictionary.call(
          addon,
          input.buffer,
          input.byteOffset,
          input.byteLength,
          id,
          history.buffer,
          length,
          workers,
        )
      );
      fixedWritten(result.byteLength, length);
      return result;
    });

  const bindBufferedLz4Reader = (
    readFrame: NonNullable<NodeAddon["lz4FrameReadParallel"]>,
    legacy: boolean,
  ): ReadLz4FrameParallel =>
  (source, limit, options) => {
    const { bytes, capacity, blockBytes, blocks, workers } = admitLz4Parallel(
      source,
      limit,
      options,
      legacy ? LZ4_LEGACY_BLOCK_BYTES : undefined,
    );
    const input = toRequestBytes(bytes);
    const { status, receipt, bytes: output } = readFrame.call(
      addon,
      input.buffer,
      input.byteOffset,
      input.byteLength,
      capacity,
      blockBytes,
      blocks,
      workers,
    );
    return lz4ParallelFrame(status, receipt, input.byteLength, capacity, (written) => {
      if (written !== output.length) throw new TypeError("Invalid native LZ4 output extent.");
      return output;
    }, legacy);
  };
  const readFrame = addon.lz4FrameReadParallel;
  const readLegacyFrame = addon.lz4LegacyFrameReadParallel;
  const readLz4FrameParallel = readFrame && bindBufferedLz4Reader(readFrame, false);
  const readLegacyLz4FrameParallel = readLegacyFrame && bindBufferedLz4Reader(readLegacyFrame, true);
  const writeLegacyFrame = addon.lz4LegacyFrameWriteParallel;
  const writeLegacyLz4FrameParallel: WriteLegacyLz4FrameParallel | undefined = writeLegacyFrame &&
    ((source, limit, options) => {
      const { bytes, capacity, maxBlocks, blocks, workers } = admitLegacyLz4ParallelWriter(source, limit, options);
      const input = toRequestBytes(bytes);
      const { status, receipt, bytes: output } = writeLegacyFrame.call(
        addon,
        input.buffer,
        input.byteOffset,
        input.byteLength,
        capacity,
        maxBlocks,
        workers,
      );
      return lz4ParallelWrite(status, receipt, input.byteLength, capacity, blocks, (written) => {
        if (written !== output.length) throw new TypeError("Invalid native legacy LZ4 output extent.");
        return output;
      }, true);
    });

  const writeFrame = addon.lz4FrameWriteParallel;
  const writeDictionaryFrame = addon.lz4FrameWriteDictionaryParallel;
  const writeLz4FrameParallel: WriteLz4FrameParallel | undefined = writeFrame && ((source, limit, options) => {
    const { bytes, capacity, blockBytes, maxBlocks, blocks, flags, size, workers, preset } = admitLz4ParallelWriter(
      source,
      limit,
      options,
    );
    if (preset && !writeDictionaryFrame) {
      throw new TypeError("The native LZ4 buffered writer does not support presets.");
    }
    const input = toRequestBytes(bytes);
    const arguments_ = [
      input.buffer,
      input.byteOffset,
      input.byteLength,
      capacity,
      blockBytes,
      maxBlocks,
      flags,
      size,
      workers,
    ] as const;
    const history = preset && toRequestBytes(preset.bytes);
    const { status, receipt, bytes: output } = preset && history && writeDictionaryFrame
      ? writeDictionaryFrame.call(
        addon,
        ...arguments_,
        preset.id,
        history.buffer,
        history.byteOffset,
        history.byteLength,
      )
      : writeFrame.call(addon, ...arguments_);
    return lz4ParallelWrite(status, receipt, input.byteLength, capacity, blocks, (written) => {
      if (written !== output.length) throw new TypeError("Invalid native LZ4 output extent.");
      return output;
    });
  });

  function bindLz4Frame(
    frame: InstanceType<NonNullable<NodeAddon["Lz4Frame"]>>,
    legacy: boolean,
  ): ReturnType<CreateLz4FrameDecoder> {
    return {
      ...(!legacy && frame.enableDictionaries && frame.provideDictionary
        ? {
          dictionary: bindLz4Dictionary((op, bytes) => {
            if (op === 0) return frame.enableDictionaries!();
            const input = bytes && toRequestBytes(bytes);
            return frame.provideDictionary!(input?.byteOffset ?? 0, input?.byteLength ?? 0, input?.buffer);
          }),
        }
        : {}),
      step(input, capacity, final = false) {
        const bytes = admitLz4FrameStep(input, capacity, final);
        const result = frame.step(toRequestBytes(bytes), capacity, final);
        return lz4FrameStep(result.status, result.receipt, bytes.length, capacity, (written) => {
          if (result.bytes.length !== written) throw new TypeError("The LZ4 addon returned an invalid output extent.");
          return result.bytes;
        }, legacy);
      },
      ...(frame.offer
        ? {
          offer(input: Uint8Array, capacity: number, final: boolean, grant?: number) {
            const bytes = admitLz4FrameStep(input, capacity, final);
            admitLz4Grant(grant, legacy ? LZ4_LEGACY_BLOCK_BYTES : undefined);
            const result = frame.offer!(toRequestBytes(bytes), capacity, final, grant);
            return lz4FrameOffer(result.status, result.receipt, bytes.length, capacity, (written) => {
              if (result.bytes.length !== written) {
                throw new TypeError("The LZ4 addon returned an invalid output extent.");
              }
              return result.bytes;
            }, legacy);
          },
        }
        : {}),
      [Symbol.dispose]() {
        frame.close();
      },
    };
  }
  const Frame = addon.Lz4Frame;
  const createLz4FrameDecoder: CreateLz4FrameDecoder | undefined = Frame &&
    ((limits) => bindLz4Frame(new Frame(...admitLz4Frame(limits)), false));
  const openLegacyFrame = addon.createLegacyLz4Frame;
  const createLegacyLz4FrameDecoder: CreateLz4FrameDecoder | undefined = openLegacyFrame && ((limits) => {
    const frame = openLegacyFrame.call(addon, ...admitLz4Frame(limits, LZ4_LEGACY_BLOCK_BYTES));
    return bindLz4Frame(frame, true);
  });

  const Sequence = addon.Lz4Sequence;
  const openMixedSequence = addon.createMixedLz4Sequence;
  const createLz4SequenceSession: CreateLz4SequenceSession | undefined = (Sequence || openMixedSequence) &&
    ((limits) => {
      const mixed = limits?.allowLegacy === true;
      const admittedLimits = admitLz4Sequence(limits);
      const sequence = mixed
        ? openMixedSequence?.call(addon, ...admittedLimits)
        : Sequence && new Sequence(...admittedLimits);
      if (!sequence) throw new TypeError("The addon does not support the requested LZ4 sequence profile.");
      return {
        ...(sequence.enableDictionaries && sequence.provideDictionary
          ? {
            dictionary: bindLz4Dictionary((op, bytes) => {
              if (op === 0) return sequence.enableDictionaries!();
              const input = bytes && toRequestBytes(bytes);
              return sequence.provideDictionary!(input?.byteOffset ?? 0, input?.byteLength ?? 0, input?.buffer);
            }),
          }
          : {}),
        offer(input, capacity, final, grant) {
          const bytes = admitLz4FrameStep(input, capacity, final);
          admitLz4Grant(grant, mixed ? LZ4_LEGACY_BLOCK_BYTES : undefined);
          const owned = toRequestBytes(bytes);
          const result = sequence.offer(owned.buffer, owned.byteOffset, owned.byteLength, capacity, final, grant);
          return lz4SequenceOffer(result.status, result.receipt, bytes.length, capacity, (written) => {
            if (written !== result.bytes.length) throw new TypeError("Invalid native LZ4 sequence output extent.");
            return result.bytes;
          }, mixed);
        },
        [Symbol.dispose]() {
          sequence.close();
        },
      };
    });

  const readBzip = addon.bzipReadParallel;
  const readBzipParallel: ReadBzipParallel | undefined = readBzip && ((input, capacity, options) => {
    const request = admitBzipParallel(input, capacity, options);
    const bytes = toRequestBytes(request.bytes);
    const result = readBzip.call(
      addon,
      bytes.buffer,
      bytes.byteOffset,
      bytes.length,
      capacity,
      request.packed.buffer,
      request.workers,
    );
    return bzipParallelReceipt(result.status, result.receipt, request, () => result.bytes);
  });

  const writeBzip = addon.bzipWriteParallel;
  const writeBzipParallel: WriteBzipParallel | undefined = writeBzip && ((input, capacity, options) => {
    const request = admitBzipParallelWrite(input, capacity, options);
    const bytes = toRequestBytes(request.bytes);
    const result = writeBzip.call(
      addon,
      bytes.buffer,
      bytes.byteOffset,
      bytes.length,
      capacity,
      request.packed.buffer,
      request.workers,
    );
    return bzipParallelWriteReceipt(result.status, result.receipt, request, () => result.bytes);
  });

  const openBzipStream = addon.createBzipStream;
  const createBzipStreamSession: CreateBzipStreamSession | undefined = openBzipStream && ((limits) => {
    const stream = openBzipStream.call(addon, packBzipLimits(limits).buffer);
    if (!stream) throw bzipStreamOpenError();
    return {
      step(input, capacity, final) {
        const bytes = toRequestBytes(admitBzipStep(input, capacity, final));
        const result = stream.step(bytes.buffer, bytes.byteOffset, bytes.length, capacity, final);
        return bzipStreamStep(result.status, result.receipt, bytes.length, capacity, final, () => result.bytes);
      },
      [Symbol.dispose]() {
        stream.close();
      },
    };
  });

  function bindBzipWriter(writer: NodeBzipSessionType | null, workers = 0): ReturnType<CreateBzipWriter> {
    if (!writer) throw bzipStreamOpenError();
    return {
      step(input, capacity, final) {
        const bytes = toRequestBytes(admitBzipStep(input, capacity, final));
        const result = writer.step(bytes.buffer, bytes.byteOffset, bytes.length, capacity, final);
        return bzipWriteStep(result.status, result.receipt, bytes.length, capacity, final, () => result.bytes, workers);
      },
      [Symbol.dispose]() {
        writer.close();
      },
    };
  }
  const openBzipWriter = addon.createBzipWriter;
  const createBzipWriter: CreateBzipWriter | undefined = openBzipWriter &&
    ((limits) => bindBzipWriter(openBzipWriter.call(addon, packBzipWriterLimits(limits).buffer)));
  const openBzipThreadedWriter = addon.createBzipThreadedWriter;
  const createBzipThreadedWriter: CreateBzipThreadedWriter | undefined = openBzipThreadedWriter &&
    ((limits, workers) =>
      bindBzipWriter(
        openBzipThreadedWriter.call(addon, packBzipWriterLimits(limits).buffer, admitBzipWorkers(workers)),
        workers,
      ));

  const Writer = addon.Lz4Writer;
  function bindLz4Writer(writer: NodeLz4WriterType): ReturnType<CreateLz4Writer> {
    return {
      step(input, capacity, final) {
        const bytes = toRequestBytes(admitLz4FrameStep(input, capacity, final));
        const result = writer.step(bytes.buffer, bytes.byteOffset, bytes.byteLength, capacity, final);
        return lz4WriteStep(result.status, result.receipt, bytes.length, capacity, (written) => {
          if (written !== result.bytes.length) throw new TypeError("Invalid native LZ4 writer output extent.");
          return result.bytes;
        });
      },
      [Symbol.dispose]() {
        writer.close();
      },
    };
  }
  const createLz4Writer: CreateLz4Writer | undefined = Writer &&
    ((limits) => bindLz4Writer(new Writer(...admitLz4Writer(limits))));
  const openLegacyWriter = addon.createLegacyLz4Writer;
  const createLegacyLz4Writer: CreateLegacyLz4Writer | undefined = openLegacyWriter &&
    ((limits) => bindLz4Writer(openLegacyWriter.call(addon, ...admitLegacyLz4Writer(limits))));
  const openLz4Dictionary = addon.createLz4DictionaryWriter;
  const createLz4DictionaryWriter: CreateLz4DictionaryWriter | undefined = openLz4Dictionary &&
    ((limits, dictionary, workers) => {
      const preset = admitLz4DictionaryWriter(limits, dictionary);
      const input = toRequestBytes(preset.bytes);
      return bindLz4Writer(openLz4Dictionary(
        ...preset.limits,
        input.byteOffset,
        input.byteLength,
        workers === undefined ? 0 : admitLz4Threads(workers),
        input.buffer,
      ));
    });
  const threaded = addon.createLz4ThreadedWriter;
  const createLz4ThreadedWriter: CreateLz4ThreadedWriter | undefined = threaded &&
    ((limits, workers = 2) => bindLz4Writer(threaded(...admitLz4Writer(limits), admitLz4Threads(workers))));

  const lzip = addon.lzipMember?.bind(addon);
  const readLzipMember: LzipMemberRead | undefined = lzip && ((source, length) => {
    checkLzipLength(length);
    const bytes = toRequestBytes(admitLzipBytes(source));
    const result = lzip(bytes.buffer, bytes.byteOffset, bytes.byteLength, length);
    checkLzipStatus(result.status);
    if (result.bytes.length !== length) throw new TypeError("Invalid native Lzip output width.");
    return toRequestBytes(result.bytes);
  });

  const lzipWrite = addon.lzipWriteMember?.bind(addon);
  const writeLzipMember: LzipMemberWrite | undefined = lzipWrite && ((source, limit) => {
    const { bytes, capacity } = admitLzipWrite(source, limit);
    const input = toRequestBytes(bytes);
    const result = lzipWrite(input.buffer, input.byteOffset, input.byteLength, capacity);
    checkLzipWriteStatus(result.status);
    checkLzipWritten(result.bytes.length, capacity);
    return toRequestBytes(result.bytes);
  });

  const lzipParallel = addon.lzipWriteParallel?.bind(addon);
  const writeLzipParallel: LzipParallelWrite | undefined = lzipParallel && ((source, limit, memberBytes, workers) => {
    const { bytes, capacity } = admitLzipParallel(source, limit, memberBytes, workers);
    const input = toRequestBytes(bytes);
    const result = lzipParallel(input.buffer, input.byteOffset, input.byteLength, capacity, memberBytes, workers);
    checkLzipWriteStatus(result.status);
    checkLzipWritten(result.bytes.length, capacity);
    return toRequestBytes(result.bytes);
  });

  const snappy = addon.snappyChunk?.bind(addon);
  const readSnappyChunk: SnappyChunkRead | undefined = snappy && ((kind, body, length) => {
    const bytes = toRequestBytes(admitSnappyChunk(kind, body, length));
    const result = snappy(kind, bytes.buffer, bytes.byteOffset, bytes.byteLength, length);
    checkSnappyChunk(result.status);
    return result.bytes;
  });

  const snappyWrite = addon.snappyWriteChunk?.bind(addon);
  const writeSnappyChunk: SnappyChunkWrite | undefined = snappyWrite && ((strategy, source) => {
    const { bytes, mode, capacity } = admitSnappyWrite(strategy, source);
    const input = toRequestBytes(bytes);
    const result = snappyWrite(mode, input.buffer, input.byteOffset, input.byteLength);
    checkSnappyWrite(result.status === 0 ? result.bytes.length : result.status, capacity);
    if (result.status !== 0) throw new TypeError("Invalid native Snappy write status.");
    return toRequestBytes(result.bytes);
  });

  const snappyParallel = addon.snappyReadParallel?.bind(addon);
  const readSnappyParallel: SnappyParallelRead | undefined = snappyParallel && ((source, options) => {
    const { bytes, maxOutputBytes, maxChunks, workers } = admitSnappyParallel(source, options);
    const input = toRequestBytes(bytes);
    const result = snappyParallel(input.buffer, input.byteOffset, input.byteLength, maxOutputBytes, maxChunks, workers);
    checkSnappyChunk(result.status);
    return result.bytes;
  });

  const snappyWriteParallel = addon.snappyWriteParallel?.bind(addon);
  const writeSnappyParallel: SnappyParallelWrite | undefined = snappyWriteParallel && ((source, options) => {
    const { bytes, capacity, maxChunks, workers, mode } = admitSnappyParallelWrite(source, options);
    const input = toRequestBytes(bytes);
    const result = snappyWriteParallel(
      mode,
      input.buffer,
      input.byteOffset,
      input.byteLength,
      capacity,
      maxChunks,
      workers,
    );
    checkSnappyWrite(result.status === 0 ? result.bytes.length : result.status, capacity, 10);
    if (result.status !== 0) throw new TypeError("Invalid native Snappy write status.");
    return toRequestBytes(result.bytes);
  });

  return {
    backend: "node",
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
    ...(addon.s3PlanUpload
      ? {
        planS3Multipart(frame, result) {
          if (frame.length !== 27 || result.length !== 12) return -28;
          const output = addon.s3PlanUpload!(toRequestBytes(frame));
          if (typeof output === "number") return output;
          if (!isBytes(output) || output.length !== result.length) return -28;
          result.set(output);
          return 0;
        },
      }
      : {}),
    checkS3(frame) {
      if (!addon.s3Check) throw new TypeError("This addon build does not expose S3.");
      if (frame.length > 2048) return -23;
      return addon.s3Check(toRequestBytes(frame));
    },
    readDeflate(source, format, length) {
      if (!addon.deflateRead) throw new TypeError("This addon build does not expose DEFLATE.");
      const { bytes, mode } = admitDeflate(source, format, length);
      try {
        return addon.deflateRead(toRequestBytes(bytes), mode, length);
      } catch (error) {
        if (error instanceof Error) {
          const status = /^DEFLATE read failed \((-\d+)\)$/.exec(error.message)?.[1];
          if (status) checkDeflateStatus(Number(status));
        }
        throw error;
      }
    },
    writeDeflate: (source, format, limit) => write(source, format, limit, false),
    writeFixedDeflate: (source, format, limit) => write(source, format, limit, true),
    readBinHex(source, fork, offset, length, options) {
      if (!addon.binhexRead) throw new TypeError("This addon build does not expose BinHex.");
      const { bytes, flags } = admitBinHex(source, fork, offset, length, options);
      try {
        const value = addon.binhexRead(toRequestBytes(bytes), offset, length, flags);
        return { bytes: value.bytes, ...binHexEvidence(value.status) };
      } catch (error) {
        if (error instanceof Error) {
          const status = /^BinHex read failed \((-\d+)\)$/.exec(error.message)?.[1];
          if (status) binHexEvidence(Number(status));
        }
        throw error;
      }
    },
    indexXar(archive) {
      if (!addon.xarIndex) throw new TypeError("This addon build does not expose XAR indexing.");
      const bytes = toRequestBytes(admitXarIndex(archive));
      try {
        return xarIndex(addon.xarIndex(bytes.buffer, bytes.byteOffset, bytes.length));
      } catch (error) {
        if (error instanceof Error) {
          const status = /^XAR index failed \((-\d+)\)$/.exec(error.message)?.[1];
          if (status) checkXarStatus(Number(status));
        }
        throw error;
      }
    },
    indexXarAt(source) {
      const index = addon.xarIndexAt?.bind(addon);
      if (!index) throw new TypeError("This addon build does not expose positional XAR indexing.");
      const result = withXarSource(source, index);
      return xarIndex(xarAtValue(result));
    },
    readXarAt(source, path, offset, length, options) {
      const read = addon.xarReadAt?.bind(addon);
      if (!read) throw new TypeError("This addon build does not expose positional XAR reads.");
      const attribute = options?.attribute;
      const { text } = xarTarget(path, offset, length, attribute);
      const flags = xarFlags(options?.verify, attribute !== undefined);
      const result = xarAtValue(
        withXarSource(source, (size, sourceRead) => read(size, sourceRead, text, offset, length, flags)),
      );
      return xarSelection(0, result.receipt, result.bytes);
    },
    readXarBatchAt(source, items, options) {
      const batch = addon.xarBatchAt?.bind(addon);
      if (!batch) throw new TypeError("This addon build does not expose positional XAR batches.");
      const { request, flags, capacity, lengths } = packXarBatch(items, options);
      const result = withXarSource(source, (size, read) => batch(size, read, request.buffer, flags));
      return xarBatchSelections(xarAtValue(result), lengths, capacity);
    },
    readXarBatch(archive, items, options) {
      if (!addon.xarBatch) throw new TypeError("This addon build does not expose XAR batch reads.");
      const { bytes: source, request, workers, flags, capacity, lengths } = admitXarBatch(archive, items, options);
      const bytes = toRequestBytes(source);
      try {
        return xarBatchSelections(
          addon.xarBatch(bytes.buffer, bytes.byteOffset, bytes.length, request.buffer, workers, flags),
          lengths,
          capacity,
        );
      } catch (error) {
        if (error instanceof Error) {
          const status = /^XAR batch failed \((-\d+)\)$/.exec(error.message)?.[1];
          if (status) checkXarStatus(Number(status));
        }
        throw error;
      }
    },
    readXar(archive, path, offset, length, options) {
      if (!addon.xarRead) throw new TypeError("This addon build does not expose XAR.");
      const request = admitXar(archive, path, offset, length, options);
      const bytes = toRequestBytes(request.bytes);
      try {
        const result = addon.xarRead(
          bytes.buffer,
          bytes.byteOffset,
          bytes.length,
          request.key.buffer,
          offset,
          length,
          request.flags,
        );
        return xarSelection(0, result.receipt, result.bytes);
      } catch (error) {
        if (error instanceof Error) {
          const status = /^XAR read failed \((-\d+)\)$/.exec(error.message)?.[1];
          if (status) checkXarStatus(Number(status));
        }
        throw error;
      }
    },
    readXz(source, offset, length) {
      if (!addon.xzRead) throw new TypeError("This addon build does not expose XZ.");
      const bytes = toRequestBytes(admitXz(source, offset, length));
      try {
        return addon.xzRead(bytes, offset, length);
      } catch (error) {
        if (error instanceof Error) {
          const status = /^XZ read failed \((-\d+)\)$/.exec(error.message)?.[1];
          if (status) checkXzStatus(Number(status));
        }
        throw error;
      }
    },
    crc32: (bytes, state = 0xffffffff) => addon.crc32(bytes, state >>> 0) >>> 0,
    createCrc64: () => new addon.Crc64(),
    createSha256: () => {
      const state = new addon.Sha256();
      return {
        reset: () => state.reset(),
        update: (bytes) => state.update(bytes),
        digest: () => state.digest(),
        hex: () => toHex(state.digest()),
      };
    },
    lz4: {
      measure: (block, history, maximum) => check(addon.lz4Measure(block, history, maximum)),
      decode(block, history, length) {
        try {
          return addon.lz4Decode(block, history, length);
        } catch (error) {
          const status = Number((error as Error).message);
          if (Number.isInteger(status)) check(status);
          throw error;
        }
      },
      hash(bytes) {
        const hash = new addon.Xxh32();
        hash.update(bytes);
        return hash.digest();
      },
      createXxh32: () => new addon.Xxh32(),
    },
    bzip: {
      open(blockBytes) {
        const state = new addon.Bzip(blockBytes);
        return {
          start(alphabet, selectors, lengths, trees, origin) {
            if (!state.start(alphabet, selectors, lengths, trees, origin)) {
              throw new TypeError("The BZip2 block shapes disagree.");
            }
          },
          run(op, window, bit, numbers, out) {
            const result = state.run(op, window, bit, numbers, out?.length ?? 0);
            numbers.set(result.subarray(0, 9));
            const code = result[9]!;
            // The addon keeps an emit in its own buffer across yields and copies it out once it is complete.
            if (code === 0 && op === 3 && out) out.set(state.output());
            return code;
          },
        };
      },
    },
    lzma: {
      open(dictionaryBytes) {
        const state = new addon.Lzma(dictionaryBytes);
        return {
          call(op, window, numbers, out) {
            const result = state.call(op, window, numbers, out?.length ?? 0);
            numbers.set(result.subarray(0, 20));
            // The addon writes into its own buffer, so the written bytes are copied out after each call.
            if (out && numbers[9]) out.set(state.output());
            return result[20]!;
          },
        };
      },
    },
  };
}

export type { BinHexOptionsType, BinHexSelectionType } from "./binhex.ts";
export type { XarSelectionType, XarSourceAtType, XarTargetOptionsType } from "./xar.ts";
