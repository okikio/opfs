/** Admission and receipt parsing shared by the LZ4 frame adapters. @module */
import { isBytes, toView } from "../bytes.ts";
import { blockError, LZ4_BLOCK_MAXIMUM } from "../codec/lz4/block.ts";
import type { Lz4HeaderType } from "../codec/lz4/types.ts";
import { FormatError } from "../format/error.ts";
import { LZ4_STATUS_BASE } from "./types.ts";

/** Cumulative limits for the foreign frame reader. */
export interface Lz4FrameLimitsType {
  readonly maxSourceBytes?: number;
  readonly maxDecodedBytes?: number;
  readonly maxBlockBytes?: number;
  readonly maxBlocks?: number;
}

/** One successful span and its cumulative, validated frame metadata. */
export interface Lz4FrameStepType {
  readonly read: number;
  readonly bytes: Uint8Array;
  readonly status: "input" | "output" | "done";
  readonly decodedBytes: number;
  readonly blocks: number;
  readonly verifiedBlocks: number;
  readonly header?: Lz4HeaderType;
}

/** Span progress or the exact decoded extent that the caller must admit. */
export type Lz4FrameOfferType =
  | Lz4FrameStepType
  | (Omit<Lz4FrameStepType, "status"> & { readonly status: "admit"; readonly decodedBlockBytes: number });

/** One modern frame. Dispose an abandoned or completed decoder to release its buffers. */
export interface Lz4FrameDecoderType extends Disposable {
  /** Resubmit the unconsumed suffix after output backpressure. Keep the EOF flag on a final suffix. */
  step(input: Uint8Array, capacity: number, final?: boolean): Lz4FrameStepType;
  /** Admit each measured block before it expands. After an admission pause, pass the exact grant. */
  offer?(input: Uint8Array, capacity: number, final: boolean, grant?: number): Lz4FrameOfferType;
}

export type CreateLz4FrameDecoder = (limits?: Lz4FrameLimitsType) => Lz4FrameDecoderType;
/** Limits for one buffered LZ4 frame with a native worker count from one to four. */
export interface Lz4ParallelFrameOptionsType extends Lz4FrameLimitsType {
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
  readonly maxFrames?: number;
}

/** Progress in one successful span and counts from complete sequence members. */
export interface Lz4SequenceStepType extends Omit<Lz4FrameStepType, "header"> {
  readonly frames: number;
  readonly verifiedFrames: number;
  readonly skippedFrames: number;
  readonly skippedBytes: number;
}

export type Lz4SequenceOfferType =
  | Lz4SequenceStepType
  | (Omit<Lz4SequenceStepType, "status"> & { readonly status: "admit"; readonly decodedBlockBytes: number });

/** Dispose completed or abandoned sequence state. Keep input finality when resubmitting a suffix. */
export interface Lz4SequenceSessionType extends Disposable {
  offer(input: Uint8Array, capacity: number, final: boolean, grant?: number): Lz4SequenceOfferType;
}

export type CreateLz4SequenceSession = (limits?: Lz4SequenceLimitsType) => Lz4SequenceSessionType;

export const lz4SequenceOfferBytes = 40;

export function admitLz4Sequence(limits: Lz4SequenceLimitsType = {}) {
  const frames = limits.maxFrames ?? 4096;
  if (!Number.isInteger(frames) || frames < 0 || frames > 0xffff_ffff) {
    throw new RangeError("Invalid LZ4 sequence frame limit.");
  }
  return [...admitLz4Frame(limits), frames] as const;
}

export const lz4FrameReceiptBytes = 32;
export const lz4FrameOfferBytes = 36;
export const lz4NoGrant = 0xffff_ffff;

export function admitLz4Grant(grant: number | undefined) {
  if (grant !== undefined && (!Number.isInteger(grant) || grant < 0 || grant > LZ4_BLOCK_MAXIMUM)) {
    throw new RangeError("Invalid LZ4 block grant.");
  }
  return grant ?? lz4NoGrant;
}

export function admitLz4Frame(limits: Lz4FrameLimitsType = {}) {
  const counts = [
    limits.maxSourceBytes ?? 64 * 1024 * 1024,
    limits.maxDecodedBytes ?? 64 * 1024 * 1024,
    limits.maxBlockBytes ?? LZ4_BLOCK_MAXIMUM,
    limits.maxBlocks ?? 100000,
  ] as const;
  if (
    counts.some((value) => !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) ||
    counts[2] === 0 || counts[2] > LZ4_BLOCK_MAXIMUM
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
export function admitLz4Parallel(input: Uint8Array, capacity: number, options: Lz4ParallelFrameOptionsType = {}) {
  if (!isBytes(input)) throw new TypeError("Invalid LZ4 frame input.");
  const bytes = toView(input);
  const [source, decoded, blockBytes, blocks] = admitLz4Frame(options);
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
): Lz4FrameStepType {
  if (code === -14) throw new Error("A native LZ4 worker failed.");
  const frame = lz4FrameStep(code, receipt, input, capacity, output);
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
): Lz4FrameStepType {
  return parseReceipt(code, receipt, input, capacity, output);
}

export function lz4FrameOffer(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  output: (length: number) => Uint8Array,
): Lz4FrameOfferType {
  if (code >= 0 && receipt.length !== lz4FrameOfferBytes) {
    throw new TypeError("The LZ4 binding returned an invalid admission receipt.");
  }
  const result = parseReceipt(code, receipt.subarray(0, lz4FrameReceiptBytes), input, capacity, output, code === 3);
  if (code !== 3) return result;
  const decodedBlockBytes = new DataView(receipt.buffer, receipt.byteOffset, receipt.byteLength)
    .getUint32(lz4FrameReceiptBytes, true);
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
): Lz4SequenceOfferType {
  assertStatus(code);
  if (receipt.length !== lz4SequenceOfferBytes) throw new TypeError("Invalid LZ4 sequence receipt.");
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
  const status = (["input", "output", "done", "admit"] as const)[code];
  if (
    status === undefined || read > input || written > capacity || written > decodedBytes ||
    verifiedBlocks > blocks || verifiedFrames > frames ||
    (status === "admit"
      ? decodedBlockBytes > LZ4_BLOCK_MAXIMUM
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
  };
  return status === "admit" ? { ...progress, status, decodedBlockBytes } : { ...progress, status };
}

function parseReceipt(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  output: (length: number) => Uint8Array,
  admission = false,
): Lz4FrameStepType {
  assertStatus(code);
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
  const status = (["input", "output", "done"] as const)[admission ? 0 : code];
  if (
    status === undefined || read > input || written > capacity || written > decodedBytes || verifiedBlocks > blocks ||
    (!admission && (status === "output" ? written !== capacity : read !== input)) ||
    flags > 31 || (flags !== 0 && !(flags & 1)) || (flags && ![65536, 262144, 1048576, 4194304].includes(blockBytes))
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

function assertStatus(code: number): void {
  if (code <= LZ4_STATUS_BASE - 1) throw blockError(LZ4_STATUS_BASE - code);
  if (code === -10) throw new FormatError("budget-exceeded", "LZ4 frame exceeds its admitted work.");
  if (code === -11) throw new FormatError("invalid-archive", "LZ4 frame or span is invalid.");
  if (code === -12) throw new FormatError("checksum-mismatch", "LZ4 frame checksum failed.");
  if (code === -13) throw new FormatError("unsupported-profile", "Unsupported LZ4 frame profile or trailing input.");
  if (code < 0) throw new TypeError("The LZ4 frame is closed or refused the supplied span.");
}
