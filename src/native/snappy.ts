/** Admission and status mapping for a verified foreign Snappy chunk. @module */
import { isBytes, toView } from "../bytes.ts";
import { FormatError, invalid } from "../format/error.ts";

/** Decode one chunk body including its leading masked CRC32C. The decoded width must be exact. */
export type SnappyChunkRead = (kind: 0 | 1, body: Uint8Array, length: number) => Uint8Array;

export function admitSnappyChunk(kind: 0 | 1, source: Uint8Array, length: number): Uint8Array {
  if (kind !== 0 && kind !== 1) throw new TypeError("Unknown Snappy data chunk type.");
  if (!isBytes(source)) throw new TypeError("Snappy chunk must be readable bytes.");
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError("Invalid Snappy decoded length.");
  const bytes = toView(source);
  if (bytes.length < 4) throw invalid("Invalid Snappy chunk size.");
  if (bytes.length > 0xff_ffff || length > 65536) {
    throw new FormatError("budget-exceeded", "Snappy chunk exceeds the wire or decoded extent.");
  }
  return bytes;
}

/** Preserve the portable reader's error codes when taking the Rust path. */
export function checkSnappyChunk(status: number): void {
  switch (status) {
    case 0:
      return;
    case -2:
      throw new RangeError("Snappy decoded length differs from the destination.");
    case -3:
      throw new Error("A native Snappy lane failed.");
    case -10:
      throw new FormatError("budget-exceeded", "Snappy read exceeded the binding limit.");
    case -11:
      throw invalid("Invalid Snappy chunk or block.");
    case -12:
      throw invalid("Snappy chunk CRC32C mismatch.");
    case -13:
      throw new Error("A native Snappy lane could not start.");
    default:
      throw new Error(`Snappy binding returned unexpected status ${status}.`);
  }
}

/** Work limits for a native buffered frame. This operation joins its Workers before returning. */
export interface SnappyParallelOptionsType {
  /** Decoded bytes to admit. Defaults to 16 MiB, with a 64 MiB hard limit. */
  readonly maxOutputBytes?: number;
  /** All chunk headers, including identifiers and skips. Defaults to 4096, with a limit of 65536. */
  readonly maxChunks?: number;
  /** Native lanes from one to four. Defaults to two. */
  readonly workers?: number;
}

/** Verify a complete buffered frame with native lanes and return one owned output. */
export type SnappyParallelRead = (source: Uint8Array, options?: SnappyParallelOptionsType) => Uint8Array;

export function admitSnappyParallel(
  source: Uint8Array,
  { maxOutputBytes = 16 * 1024 * 1024, maxChunks = 4096, workers = 2 }: SnappyParallelOptionsType = {},
) {
  if (!isBytes(source)) throw new TypeError("Snappy frame must be readable bytes.");
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0 || maxOutputBytes > 64 * 1024 * 1024) {
    throw new RangeError("Invalid Snappy frame output limit.");
  }
  if (!Number.isInteger(maxChunks) || maxChunks < 0 || maxChunks > 65536) {
    throw new RangeError("Invalid Snappy frame chunk limit.");
  }
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) throw new RangeError("Invalid Snappy Worker count.");
  const bytes = toView(source);
  if (bytes.length > 64 * 1024 * 1024) throw new FormatError("budget-exceeded", "Snappy frame exceeds the input cap.");
  return { bytes, maxOutputBytes, maxChunks, workers };
}
