/** Admission and receipt parsing shared by the LZ4 frame adapters. @module */
import { isBytes, toView } from "../bytes.ts";
import { blockError, LZ4_BLOCK_MAXIMUM, LZ4_LEGACY_BLOCK_BYTES } from "../codec/lz4/block.ts";
import type { Lz4EncoderOptionsType, Lz4HeaderType, Lz4WriteDictionaryType } from "../codec/lz4/types.ts";
import { FormatError } from "../format/error.ts";
import { LZ4_STATUS_BASE } from "./types.ts";

/** Cumulative limits for the foreign frame reader. */
export interface Lz4FrameLimitsType {
  /** Maximum compressed input for a decoder or original input for a writer, in bytes. */
  readonly maxSourceBytes?: number;
  /** Maximum number of bytes the decoder may expand before refusing the input. */
  readonly maxDecodedBytes?: number;
  /** Maximum working size of one block, in bytes. */
  readonly maxBlockBytes?: number;
  /** Maximum number of blocks admitted over the whole operation. */
  readonly maxBlocks?: number;
}

/** One successful span and its cumulative, validated frame metadata. */
export interface Lz4FrameStepType {
  /** Number of bytes consumed from the input span offered to this step. Resubmit any unread suffix. */
  readonly read: number;
  /** Owned bytes produced during this step. A productive step may leave an unread input suffix. */
  readonly bytes: Uint8Array;
  /** Supply more source on input, continue draining on output, and stop the current session on done. */
  readonly status: "input" | "output" | "done";
  /** Cumulative decoded bytes, including bytes produced during previous calls. */
  readonly decodedBytes: number;
  /** Cumulative number of completed blocks. */
  readonly blocks: number;
  /** Number of blocks with a declared checksum that was checked successfully. */
  readonly verifiedBlocks: number;
  /** Parsed frame header when enough source bytes have arrived. */
  readonly header?: Lz4HeaderType;
}

/** Span progress or the exact decoded extent that the caller must admit. */
export type Lz4FrameOfferType =
  | Lz4FrameStepType
  | Lz4DictionaryOfferType<Lz4FrameStepType>
  | (Omit<Lz4FrameStepType, "status"> & { readonly status: "admit"; readonly decodedBlockBytes: number });

/** A descriptor pause carries an optional unsigned ID, including zero. */
export type Lz4DictionaryOfferType<Step> = Omit<Step, "status"> & {
  readonly status: "dictionary";
  readonly dictionaryId?: number;
};

/** External history for the current decoder only. The decoder copies the suffix on provision. */
export interface Lz4DictionarySessionType {
  /** Enable descriptor pauses before the first offer. Use governed offers for this session. */
  enable(): void;
  /** Answer the suspended descriptor. Undefined declines the preset and empty bytes supply one. */
  provide(bytes?: Uint8Array): void;
}

/** Keep one history window and distinguish a missing dictionary from an explicit empty preset. */
export function bindLz4Dictionary(
  control: (operation: 0 | 1 | 2, bytes?: Uint8Array) => number,
): Lz4DictionarySessionType {
  return {
    enable() {
      checkLz4Status(control(0));
    },
    provide(bytes) {
      if (bytes === undefined) {
        checkLz4Status(control(1));
        return;
      }
      checkLz4Status(control(2, lz4DictionarySuffix(bytes)));
    },
  };
}

/** The dictionary suffix borrowed only for the synchronous input copy. */
export function lz4DictionarySuffix(bytes: Uint8Array): Uint8Array {
  if (!isBytes(bytes)) throw new TypeError("The LZ4 dictionary resolver must return bytes.");
  const view = toView(bytes);
  return view.subarray(Math.max(0, view.length - 65536));
}

/** One modern frame. Dispose an abandoned or completed decoder to release its buffers. */
export interface Lz4FrameDecoderType extends Disposable {
  /** Present when the native artifact supports dictionary selection. */
  readonly dictionary?: Lz4DictionarySessionType;
  /** Resubmit the unconsumed suffix after output backpressure. Keep the EOF flag on a final suffix. */
  step(input: Uint8Array, capacity: number, final?: boolean): Lz4FrameStepType;
  /** Admit each measured block before it expands. After an admission pause, pass the exact grant. */
  offer?(input: Uint8Array, capacity: number, final: boolean, grant?: number): Lz4FrameOfferType;
}

/** Open a bounded decoder for one LZ4 frame. */
export type CreateLz4FrameDecoder = (limits?: Lz4FrameLimitsType) => Lz4FrameDecoderType;
/** Limits for one buffered LZ4 frame with a native worker count from one to four. */
export interface Lz4ParallelFrameOptionsType extends Lz4FrameLimitsType {
  /** Maximum native workers the operation may use. */
  readonly workers?: number;
}

/** Read one complete frame into at most the requested number of owned output bytes. */
export type ReadLz4FrameParallel = (
  input: Uint8Array,
  capacity: number,
  options?: Lz4ParallelFrameOptionsType,
) => Lz4FrameStepType;

/** Limits across every member of one foreign LZ4 sequence. */
export interface Lz4SequenceLimitsType extends Lz4FrameLimitsType {
  /** Maximum number of frames admitted across this input sequence. */
  readonly maxFrames?: number;
  /** Admit legacy members and use receipts with a separate legacy frame count. */
  readonly allowLegacy?: boolean;
}

/** Progress in one successful span and counts from complete sequence members. */
export interface Lz4SequenceStepType extends Omit<Lz4FrameStepType, "header"> {
  /** Number of ordinary frames completely consumed. */
  readonly frames: number;
  /** Number of ordinary frames whose declared content checksum matched. */
  readonly verifiedFrames: number;
  /** Number of legacy frames consumed when mixed-frame decoding is enabled. */
  readonly legacyFrames?: number;
  /** Number of skippable frames consumed from the sequence. */
  readonly skippedFrames: number;
  /** Payload bytes skipped across skippable frames. */
  readonly skippedBytes: number;
}

/** A sequence step may return progress, request a named dictionary, or pause at decoded-block admission. */
export type Lz4SequenceOfferType =
  | Lz4SequenceStepType
  | Lz4DictionaryOfferType<Lz4SequenceStepType>
  | (Omit<Lz4SequenceStepType, "status"> & { readonly status: "admit"; readonly decodedBlockBytes: number });

/** Dispose completed or abandoned sequence state. Keep input finality when resubmitting a suffix. */
export interface Lz4SequenceSessionType extends Disposable {
  /** Present when the native artifact supports dictionary selection. */
  readonly dictionary?: Lz4DictionarySessionType;
  /** Offer input with an optional decoded-block grant. An admission reply asks for a new grant before decoding. */
  offer(input: Uint8Array, capacity: number, final: boolean, grant?: number): Lz4SequenceOfferType;
}

/** Open a bounded decoder for concatenated and skippable LZ4 frames. */
export type CreateLz4SequenceSession = (limits?: Lz4SequenceLimitsType) => Lz4SequenceSessionType;

export const lz4SequenceOfferBytes = 40;
export const lz4MixedSequenceOfferBytes = lz4SequenceOfferBytes + Uint32Array.BYTES_PER_ELEMENT;

export function admitLz4Sequence(
  limits: Lz4SequenceLimitsType = {},
): Lz4SequenceLimitsArgs {
  const frames = limits.maxFrames ?? 4096;
  if (!Number.isInteger(frames) || frames < 0 || frames > 0xffff_ffff) {
    throw new RangeError("Invalid LZ4 sequence frame limit.");
  }
  return [...admitLz4Frame(limits, limits.allowLegacy ? LZ4_LEGACY_BLOCK_BYTES : LZ4_BLOCK_MAXIMUM), frames] as const;
}

export const lz4FrameReceiptBytes = 32;
export const lz4FrameOfferBytes = 36;
export const lz4NoGrant = 0xffff_ffff;

export function admitLz4Grant(grant: number | undefined, maximum = LZ4_BLOCK_MAXIMUM) {
  if (grant !== undefined && (!Number.isInteger(grant) || grant < 0 || grant > maximum)) {
    throw new RangeError("Invalid LZ4 block grant.");
  }
  return grant ?? lz4NoGrant;
}

export function admitLz4Frame(
  limits: Lz4FrameLimitsType = {},
  maximum = LZ4_BLOCK_MAXIMUM,
): Lz4FrameLimitsArgs {
  const counts = [
    limits.maxSourceBytes ?? 64 * 1024 * 1024,
    limits.maxDecodedBytes ?? 64 * 1024 * 1024,
    limits.maxBlockBytes ?? maximum,
    limits.maxBlocks ?? 100000,
  ] as const;
  if (
    counts.some((value) => !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) ||
    counts[2] === 0 || counts[2] > maximum
  ) throw new RangeError("Invalid LZ4 frame limit.");
  return counts;
}

export function admitLz4FrameStep(input: Uint8Array, capacity: number, final: boolean): Uint8Array {
  if (!isBytes(input) || typeof final !== "boolean") throw new TypeError("Invalid LZ4 frame input.");
  const bytes = toView(input);
  if (bytes.length > 65536 || !Number.isInteger(capacity) || capacity < 0 || capacity > 65536) {
    throw new RangeError("LZ4 frame input and output spans cannot exceed 64 KiB.");
  }
  return bytes;
}

/** Admit before the native call or its managed output allocation. */
export function admitLz4Parallel(
  input: Uint8Array,
  capacity: number,
  options: Lz4ParallelFrameOptionsType = {},
  maximum = LZ4_BLOCK_MAXIMUM,
) {
  if (!isBytes(input)) throw new TypeError("Invalid LZ4 frame input.");
  const bytes = toView(input);
  const [source, decoded, blockBytes, blocks] = admitLz4Frame(options, maximum);
  const { workers = 2 } = options;
  if (!Number.isInteger(capacity) || capacity < 0 || capacity > 64 * 1024 * 1024) {
    throw new RangeError("Buffered native LZ4 output capacity must be between 0 and 64 MiB.");
  }
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Native LZ4 requires one to four workers.");
  }
  if (bytes.length > source) throw new FormatError("budget-exceeded", "LZ4 frame exceeds its admitted input.");
  return { bytes, capacity: Math.min(capacity, decoded), blockBytes, blocks, workers };
}

/** Only an exact full-frame receipt may expose bytes from the native buffered call. */
export function lz4ParallelFrame(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  output: (length: number) => Uint8Array,
  legacy = false,
): Lz4FrameStepType {
  if (code === -14) throw new Error("A native LZ4 worker failed.");
  const frame = lz4FrameStep(code, receipt, input, capacity, output, legacy);
  if (frame.status !== "done" || !frame.header || frame.decodedBytes !== frame.bytes.length) {
    throw new TypeError("Invalid native LZ4 completion receipt.");
  }
  return frame;
}

/** Read only the receipt's verified prefix. Error statuses never publish output. */
export function lz4FrameStep(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  output: (length: number) => Uint8Array,
  legacy = false,
): Lz4FrameStepType {
  return parseReceipt(code, receipt, input, capacity, output, false, legacy);
}

export function lz4FrameOffer(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  output: (length: number) => Uint8Array,
  legacy = false,
): Lz4FrameOfferType {
  if (code >= 0 && receipt.length !== lz4FrameOfferBytes) {
    throw new TypeError("The LZ4 binding returned an invalid admission receipt.");
  }
  const result = parseReceipt(
    code,
    receipt.subarray(0, lz4FrameReceiptBytes),
    input,
    capacity,
    output,
    code >= 3 && code <= 5,
    legacy,
  );
  if (code < 3) return result;
  const decodedBlockBytes = new DataView(receipt.buffer, receipt.byteOffset, receipt.byteLength)
    .getUint32(lz4FrameReceiptBytes, true);
  if (code === 4 || code === 5) {
    if (legacy || result.header || result.decodedBytes || result.blocks || (code === 4 && decodedBlockBytes !== 0)) {
      throw new TypeError("The LZ4 binding returned an invalid dictionary request.");
    }
    return { ...result, status: "dictionary", ...(code === 5 ? { dictionaryId: decodedBlockBytes } : {}) };
  }
  if (!result.header || decodedBlockBytes > result.header.blockBytes) {
    throw new TypeError("The LZ4 binding returned an invalid block admission.");
  }
  return { ...result, status: "admit", decodedBlockBytes };
}

/** Validate a foreign sequence receipt before exposing its output. */
export function lz4SequenceOffer(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  output: (length: number) => Uint8Array,
  mixed = false,
): Lz4SequenceOfferType {
  checkLz4Status(code);
  if (receipt.length !== (mixed ? lz4MixedSequenceOfferBytes : lz4SequenceOfferBytes)) {
    throw new TypeError("Invalid LZ4 sequence receipt.");
  }
  const view = new DataView(receipt.buffer, receipt.byteOffset, receipt.byteLength);
  const read = view.getUint32(0, true);
  const written = view.getUint32(4, true);
  const decodedBytes = view.getUint32(8, true);
  const blocks = view.getUint32(12, true);
  const verifiedBlocks = view.getUint32(16, true);
  const frames = view.getUint32(20, true);
  const verifiedFrames = view.getUint32(24, true);
  const skippedFrames = view.getUint32(28, true);
  const skippedBytes = view.getUint32(32, true);
  const decodedBlockBytes = view.getUint32(36, true);
  const legacyFrames = mixed ? view.getUint32(lz4SequenceOfferBytes, true) : undefined;
  const status = (["input", "output", "done", "admit", "dictionary", "dictionary"] as const)[code];
  if (
    status === undefined || read > input || written > capacity || written > decodedBytes ||
    verifiedBlocks > blocks || verifiedFrames > frames ||
    (status === "admit"
      ? decodedBlockBytes > (mixed ? LZ4_LEGACY_BLOCK_BYTES : LZ4_BLOCK_MAXIMUM)
      : status === "dictionary"
      ? code === 4 && decodedBlockBytes !== 0
      : decodedBlockBytes !== 0 || (status === "output" ? written !== capacity : read !== input))
  ) throw new TypeError("The LZ4 binding returned invalid sequence progress.");
  const progress = {
    read,
    bytes: output(written),
    decodedBytes,
    blocks,
    verifiedBlocks,
    frames,
    verifiedFrames,
    skippedFrames,
    skippedBytes,
    ...(legacyFrames === undefined ? {} : { legacyFrames }),
  };
  if (status === "dictionary") {
    return { ...progress, status, ...(code === 5 ? { dictionaryId: decodedBlockBytes } : {}) };
  }
  return status === "admit" ? { ...progress, status, decodedBlockBytes } : { ...progress, status };
}

function parseReceipt(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  output: (length: number) => Uint8Array,
  paused = false,
  legacy = false,
): Lz4FrameStepType {
  checkLz4Status(code);
  if (receipt.length !== lz4FrameReceiptBytes) throw new TypeError("The LZ4 binding returned an invalid receipt.");
  const view = new DataView(receipt.buffer, receipt.byteOffset, receipt.byteLength);
  const read = view.getUint32(0, true);
  const written = view.getUint32(4, true);
  const decodedBytes = view.getUint32(8, true);
  const blocks = view.getUint32(12, true);
  const verifiedBlocks = view.getUint32(16, true);
  const flags = view.getUint32(20, true);
  const blockBytes = view.getUint32(24, true);
  const contentSize = view.getUint32(28, true);
  const status = (["input", "output", "done"] as const)[paused ? 0 : code];
  const validHeader = legacy
    ? verifiedBlocks === 0 && contentSize === 0 &&
      (flags === 0 ? blockBytes === 0 : flags === 3 && blockBytes === LZ4_LEGACY_BLOCK_BYTES)
    : flags <= 31 && (flags === 0 || Boolean(flags & 1) && [65536, 262144, 1048576, 4194304].includes(blockBytes));
  if (
    status === undefined || read > input || written > capacity || written > decodedBytes || verifiedBlocks > blocks ||
    (!paused && (status === "output" ? written !== capacity : read !== input)) ||
    !validHeader
  ) throw new TypeError("The LZ4 binding returned invalid frame progress.");
  const header = flags & 1
    ? {
      independent: Boolean(flags & 2),
      blockChecksum: Boolean(flags & 4),
      contentChecksum: Boolean(flags & 8),
      blockBytes,
      ...(flags & 16 ? { contentSize } : {}),
    }
    : undefined;
  return { read, bytes: output(written), status, decodedBytes, blocks, verifiedBlocks, ...(header ? { header } : {}) };
}

/** Translate a refused LZ4 ABI call before exposing its output or resuming a paused descriptor. */
export function checkLz4Status(code: number): void {
  if (code <= LZ4_STATUS_BASE - 1) throw blockError(LZ4_STATUS_BASE - code);
  if (code === -10) throw new FormatError("budget-exceeded", "LZ4 frame exceeds its admitted work.");
  if (code === -11) throw new FormatError("invalid-archive", "LZ4 frame or span is invalid.");
  if (code === -12) throw new FormatError("checksum-mismatch", "LZ4 frame checksum failed.");
  if (code === -13) throw new FormatError("unsupported-profile", "Unsupported LZ4 frame profile or trailing input.");
  if (code < 0) throw new TypeError("The LZ4 frame is closed or refused the supplied span.");
}

/** Descriptor and cumulative limits for the native independent-block writer. */
export type Lz4WriterLimitsType = Pick<
  Lz4EncoderOptionsType,
  | "strategy"
  | "blockBytes"
  | "blockMode"
  | "blockChecksum"
  | "contentChecksum"
  | "contentSize"
  | "maxSourceBytes"
  | "maxDecodedBytes"
  | "maxOutputBytes"
  | "maxBlocks"
>;

/** A successful span and cumulative work from the native writer. */
export interface Lz4WriteStepType {
  /** Number of bytes consumed from the input span offered to this step. Resubmit any unread suffix. */
  readonly read: number;
  /** Owned bytes produced during this step. A productive step may leave an unread input suffix. */
  readonly bytes: Uint8Array;
  /** Supply more source on input, continue draining on output, and stop the current session on done. */
  readonly status: "input" | "output" | "done";
  /** Cumulative bytes consumed by this session, including format framing on decode. */
  readonly inputBytes: number;
  /** Cumulative bytes produced by this session. */
  readonly outputBytes: number;
  /** Number of blocks written with LZ4 compressed payloads. */
  readonly compressedBlocks: number;
  /** Number of blocks written as literal payloads. */
  readonly storedBlocks: number;
}

/** An owned writer. Keep the final flag when resubmitting an unconsumed suffix. */
export interface Lz4WriterSessionType extends Disposable {
  /** Advance the writer within the output capacity, in bytes. Preserve finality when offering an unread suffix. */
  step(input: Uint8Array, capacity: number, final: boolean): Lz4WriteStepType;
}

/** Open an incremental modern LZ4 frame writer. */
export type CreateLz4Writer = (limits?: Lz4WriterLimitsType) => Lz4WriterSessionType;

/** Legacy framing accepts cumulative limits and uses the format's fixed block size. */
export type Lz4LegacyWriterLimitsType = Pick<
  Lz4WriterLimitsType,
  "maxSourceBytes" | "maxDecodedBytes" | "maxOutputBytes" | "maxBlocks"
>;
/** Open an incremental legacy LZ4 frame writer with the legacy block layout. */
export type CreateLegacyLz4Writer = (limits?: Lz4LegacyWriterLimitsType) => Lz4WriterSessionType;

/** Admit the fixed legacy magic and the limits sent to each host. */
export function admitLegacyLz4Writer(
  limits: Lz4LegacyWriterLimitsType = {},
): Lz4LegacyWriteArgs {
  const counts = lz4WriterBudgets(limits);
  if (counts[1] < 4) throw new FormatError("budget-exceeded", "Legacy LZ4 magic exceeds its work budget.");
  return counts;
}

function lz4WriterBudgets(limits: Lz4LegacyWriterLimitsType) {
  const input = Math.min(limits.maxSourceBytes ?? 64 * 1024 * 1024, limits.maxDecodedBytes ?? 64 * 1024 * 1024);
  const counts = [input, limits.maxOutputBytes ?? 64 * 1024 * 1024, limits.maxBlocks ?? 100000] as const;
  if (counts.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff_ffff)) {
    throw new RangeError("Invalid native LZ4 writer limit.");
  }
  return counts;
}

/** Open a writer that copies the preset before returning. Omit workers for serial encoding. */
export type CreateLz4DictionaryWriter = (
  limits: Lz4WriterLimitsType,
  dictionary: Lz4WriteDictionaryType,
  workers?: number,
) => Lz4WriterSessionType;

/** Encode the optional ID separately from the preset bytes. A present ID may be zero. */
export function admitLz4DictionaryWriter(limits: Lz4WriterLimitsType, dictionary: Lz4WriteDictionaryType): {
  limits: Lz4DictionaryWriteArgs;
  bytes: Uint8Array;
} {
  const [input, output, block, blocks, flags, size] = admitLz4Writer(limits);
  const preset = admitLz4WritePreset(dictionary);
  return {
    limits: [input, output, block, blocks, flags | preset.flag, size, preset.id] as const,
    bytes: preset.bytes,
  };
}

/** Validate the ID separately from the immutable history suffix lent to the native writer. */
function admitLz4WritePreset(dictionary: Lz4WriteDictionaryType) {
  const id = dictionary.id;
  if (id !== undefined && (!Number.isInteger(id) || id < 0 || id > 0xffffffff)) {
    throw new RangeError("The LZ4 dictionary ID must be an unsigned 32-bit integer.");
  }
  return {
    flag: id === undefined ? 0 : 16,
    id: id ?? 0,
    bytes: lz4DictionarySuffix(dictionary.bytes),
  };
}

/** Open an incremental frame writer with scoped native threads. Workers default to two. */
export type CreateLz4ThreadedWriter = (limits?: Lz4WriterLimitsType, workers?: number) => Lz4WriterSessionType;

/** Check the requested thread count before opening native state. */
export function admitLz4Threads(workers: number): number {
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Invalid LZ4 writer worker count.");
  }
  return workers;
}

export const lz4WriteReceiptBytes = 24;

/** Convert writer options into the fixed C ABI arguments, without truncating counts. */
export function admitLz4Writer(
  limits: Lz4WriterLimitsType = {},
): Lz4WriteArgs {
  const {
    blockBytes = 65536,
    strategy = "fast",
    blockChecksum = true,
    contentChecksum = true,
    contentSize,
  } = limits;
  const [maxInput, maxOutputBytes, maxBlocks] = lz4WriterBudgets(limits);
  if (
    (contentSize !== undefined && (!Number.isInteger(contentSize) || contentSize < 0 || contentSize > 0xffff_ffff)) ||
    ![65536, 262144, 1048576, LZ4_BLOCK_MAXIMUM].includes(blockBytes)
  ) throw new RangeError("Invalid native LZ4 writer limit.");
  if (
    (strategy !== "fast" && strategy !== "stored") ||
    typeof blockChecksum !== "boolean" || typeof contentChecksum !== "boolean"
  ) {
    throw new TypeError("Invalid native LZ4 writer options.");
  }
  if ((contentSize ?? 0) > maxInput || maxOutputBytes < (contentSize === undefined ? 7 : 15)) {
    throw new FormatError("budget-exceeded", "Native LZ4 writer descriptor exceeds its work budget.");
  }
  const mode = limits.blockMode ?? "independent";
  if (mode !== "independent" && mode !== "linked") throw new TypeError("Invalid LZ4 block mode.");
  const flags = Number(strategy === "fast") | Number(blockChecksum) << 1 | Number(contentChecksum) << 2 |
    ((Number(contentSize !== undefined) << 3) | (Number(mode === "linked") << 5));
  return [maxInput, maxOutputBytes, blockBytes, maxBlocks, flags, contentSize ?? 0] as const;
}

/** Validate receipt fields before copying or returning the encoded span. */
export function lz4WriteStep(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  output: (length: number) => Uint8Array,
): Lz4WriteStepType {
  if (code === -14) throw new Error("A native LZ4 writer thread failed.");
  if (code === -10) throw new FormatError("budget-exceeded", "LZ4 writer exceeds its admitted work.");
  if (code === -11) throw new FormatError("invalid-archive", "LZ4 writer refused the input length or final span.");
  if (code < 0) throw new TypeError("The LZ4 writer is closed or refused the supplied span.");
  const status = (["input", "output", "done"] as const)[code];
  if (!status || receipt.length !== lz4WriteReceiptBytes) throw new TypeError("Invalid native LZ4 writer receipt.");
  const view = new DataView(receipt.buffer, receipt.byteOffset, receipt.byteLength);
  const read = view.getUint32(0, true);
  const written = view.getUint32(4, true);
  const inputBytes = view.getUint32(8, true);
  const outputBytes = view.getUint32(12, true);
  const compressedBlocks = view.getUint32(16, true);
  const storedBlocks = view.getUint32(20, true);
  if (
    read > input || read > inputBytes || written > capacity || written > outputBytes ||
    (status === "output" ? written !== capacity : read !== input)
  ) throw new TypeError("Invalid native LZ4 writer progress.");
  return { status, read, bytes: output(written), inputBytes, outputBytes, compressedBlocks, storedBlocks };
}

/** Descriptor, input limits and scoped worker count for one complete native frame write. */
export interface Lz4ParallelWriterOptionsType extends Omit<Lz4WriterLimitsType, "maxOutputBytes"> {
  /** Number of native workers, from one to four. Defaults to two. */
  readonly workers?: number;
  /** Preset history used by each independent block, or by the first linked block. */
  readonly dictionary?: Lz4WriteDictionaryType;
}

/** Write one complete frame within an explicit output capacity, up to 64 MiB. */
export type WriteLz4FrameParallel = (
  input: Uint8Array,
  capacity: number,
  options?: Lz4ParallelWriterOptionsType,
) => Lz4WriteStepType & { readonly status: "done" };

/** Cumulative source limits and one to four workers for a complete legacy frame. */
export interface Lz4LegacyParallelWriterOptionsType extends Omit<Lz4LegacyWriterLimitsType, "maxOutputBytes"> {
  /** Maximum native workers the operation may use. */
  readonly workers?: number;
}

/** Compress independent legacy blocks with native threads and emit them in input order. */
export type WriteLegacyLz4FrameParallel = (
  input: Uint8Array,
  capacity: number,
  options?: Lz4LegacyParallelWriterOptionsType,
) => ReturnType<WriteLz4FrameParallel>;

/** Validate source, capacity and the fixed legacy block count before lending any bytes. */
export function admitLegacyLz4ParallelWriter(
  source: Uint8Array,
  capacity: number,
  { workers = 2, ...options }: Lz4LegacyParallelWriterOptionsType = {},
) {
  const bytes = admitLz4BufferedWrite(source, capacity, workers);
  const [inputLimit, , maxBlocks] = admitLegacyLz4Writer({ ...options, maxOutputBytes: capacity });
  const blocks = Math.ceil(bytes.length / LZ4_LEGACY_BLOCK_BYTES);
  if (bytes.length > inputLimit || blocks > maxBlocks) {
    throw new FormatError("budget-exceeded", "Native legacy LZ4 writer input exceeds its work budget.");
  }
  return { bytes, capacity, maxBlocks, blocks, workers };
}

/** Check the whole buffered write before allocating the destination or lending bytes to Rust. */
export function admitLz4ParallelWriter(
  source: Uint8Array,
  capacity: number,
  { workers = 2, dictionary, ...options }: Lz4ParallelWriterOptionsType = {},
) {
  const bytes = admitLz4BufferedWrite(source, capacity, workers);
  const [inputLimit, , blockBytes, maxBlocks, flags, size] = admitLz4Writer({ ...options, maxOutputBytes: capacity });
  const blocks = Math.ceil(bytes.length / blockBytes);
  if (bytes.length > inputLimit || blocks > maxBlocks) {
    throw new FormatError("budget-exceeded", "Native LZ4 writer input exceeds its work budget.");
  }
  if (options.contentSize !== undefined && options.contentSize !== bytes.length) {
    throw new FormatError("invalid-archive", "Native LZ4 writer input differs from its declared size.");
  }
  const preset = dictionary === undefined ? undefined : admitLz4WritePreset(dictionary);
  return { bytes, capacity, blockBytes, maxBlocks, blocks, flags: flags | (preset?.flag ?? 0), size, workers, preset };
}

function admitLz4BufferedWrite(source: Uint8Array, capacity: number, workers: number): Uint8Array {
  if (!isBytes(source)) throw new TypeError("The LZ4 writer needs bytes.");
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Invalid LZ4 writer worker count.");
  }
  if (!Number.isInteger(capacity) || capacity < 0 || capacity > 64 * 1024 * 1024) {
    throw new RangeError("Invalid native LZ4 output capacity.");
  }
  return toView(source);
}

/** A buffered writer can only succeed with its complete and internally consistent receipt. */
export function lz4ParallelWrite(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  blocks: number,
  output: (length: number) => Uint8Array,
  legacy = false,
): ReturnType<WriteLz4FrameParallel> {
  const step = lz4WriteStep(code, receipt, input, capacity, output);
  if (
    step.status !== "done" || step.inputBytes !== input || step.outputBytes !== step.bytes.length ||
    step.compressedBlocks + step.storedBlocks !== blocks || (legacy && step.storedBlocks !== 0)
  ) throw new TypeError("Invalid native LZ4 buffered writer receipt.");
  return { ...step, status: step.status };
}

/** Unsigned byte budgets for compressed input, decoded output and one decoded block, followed by the block count. */
export type Lz4FrameLimitsArgs = readonly [source: number, decoded: number, block: number, blocks: number];

/** Frame decoder budgets followed by the maximum number of concatenated frames. */
export type Lz4SequenceLimitsArgs = readonly [
  source: number,
  decoded: number,
  block: number,
  blocks: number,
  frames: number,
];

/** Legacy writer input and output byte budgets and maximum number of blocks. */
export type Lz4LegacyWriteArgs = readonly [input: number, output: number, blocks: number];

/** Writer byte and block budgets, followed by ABI option bits and the declared content size. */
export type Lz4WriteArgs = readonly [
  input: number,
  output: number,
  block: number,
  blocks: number,
  flags: number,
  size: number,
];

/** Frame writer arguments followed by the preset ID. The flags indicate whether the ID is present. */
export type Lz4DictionaryWriteArgs = readonly [
  input: number,
  output: number,
  block: number,
  blocks: number,
  flags: number,
  size: number,
  dictionaryId: number,
];
