/** Admission and receipt parsing shared by the LZ4 frame adapters. @module */
import { isBytes, toView } from "../bytes.ts";
import { blockError } from "../codec/lz4/block.ts";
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

/** One modern frame. Dispose an abandoned or completed decoder to release its buffers. */
export interface Lz4FrameDecoderType extends Disposable {
  /** Resubmit the unconsumed suffix after output backpressure. Keep the EOF flag on a final suffix. */
  step(input: Uint8Array, capacity: number, final?: boolean): Lz4FrameStepType;
}

export type CreateLz4FrameDecoder = (limits?: Lz4FrameLimitsType) => Lz4FrameDecoderType;
export const lz4FrameReceiptBytes = 32;

export function admitLz4Frame(limits: Lz4FrameLimitsType = {}) {
  const counts = [
    limits.maxSourceBytes ?? 64 * 1024 * 1024,
    limits.maxDecodedBytes ?? 64 * 1024 * 1024,
    limits.maxBlockBytes ?? 4 * 1024 * 1024,
    limits.maxBlocks ?? 100000,
  ] as const;
  if (
    counts.some((value) => !Number.isInteger(value) || value < 0 || value > 0xffff_ffff) ||
    counts[2] === 0 || counts[2] > 4 * 1024 * 1024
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

/** Read only the receipt's verified prefix. Error statuses never publish output. */
export function lz4FrameStep(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  output: (length: number) => Uint8Array,
): Lz4FrameStepType {
  if (code <= LZ4_STATUS_BASE - 1) throw blockError(LZ4_STATUS_BASE - code);
  if (code === -10) throw new FormatError("budget-exceeded", "LZ4 frame exceeds its admitted work.");
  if (code === -11) throw new FormatError("invalid-archive", "LZ4 frame or span is invalid.");
  if (code === -12) throw new FormatError("checksum-mismatch", "LZ4 frame checksum failed.");
  if (code === -13) throw new FormatError("unsupported-profile", "Unsupported LZ4 frame profile or trailing input.");
  if (code < 0) throw new TypeError("The LZ4 frame is closed or refused the supplied span.");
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
  const status = (["input", "output", "done"] as const)[code];
  if (
    status === undefined || read > input || written > capacity || written > decodedBytes || verifiedBlocks > blocks ||
    (status === "output" ? written !== capacity : read !== input) ||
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
