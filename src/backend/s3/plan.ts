/** Admission for known-length S3 multipart part bodies. @module */
import { S3_LIMITS } from "./schema.ts";

/** An optional metadata-only Rust planner. Both buffers are borrowed for the synchronous call. */
export interface S3MultipartKernel {
  /** Writes a fixed 12-byte plan on success and returns zero, or returns a negative refusal. */
  planS3Multipart(frame: Uint8Array<ArrayBuffer>, result: Uint8Array<ArrayBuffer>): number;
}

/** Memory admission and optional native planning for a known-length object. */
export interface S3MultipartOptionsType {
  /** Maximum retained bytes in admitted part bodies per upload. Excludes producer and transport storage. */
  readonly maxInFlightBytes: number;
  /** Selects the same admission through a loaded Rust backend. */
  readonly native?: Partial<S3MultipartKernel>;
}

/** Part sizes and concurrency admitted before an upload begins. */
export interface S3MultipartPlanType {
  /** Largest actual part, which can be shorter than the preferred size for a single-part object. */
  readonly partBytes: number;
  /** Number of parts needed to cover the entire object, including the possibly shorter last part. */
  readonly parts: number;
  /** Number of complete part bodies the uploader may retain simultaneously. */
  readonly concurrency: number;
}

/** Plan before locking the source or starting any provider work. The Rust and TypeScript paths use the same ceilings. */
export function planS3Multipart(
  size: number,
  preferred: number,
  requested: number,
  { maxInFlightBytes, native }: S3MultipartOptionsType,
): S3MultipartPlanType {
  if (!Number.isSafeInteger(size) || size < 1 || size > S3_LIMITS.maxObjectBytes) {
    throw new RangeError("S3 multipart requires a positive, supported object size.");
  }
  if (!Number.isSafeInteger(preferred) || preferred < S3_LIMITS.minPartBytes || preferred > S3_LIMITS.maxPartBytes) {
    throw new RangeError("Invalid S3 multipart part size.");
  }
  if (
    !Number.isSafeInteger(requested) || requested < 1 || !Number.isSafeInteger(maxInFlightBytes) || maxInFlightBytes < 1
  ) {
    throw new RangeError("S3 multipart needs a positive part byte budget and concurrency.");
  }
  const partBytes = Math.min(size, Math.max(preferred, Math.ceil(size / S3_LIMITS.maxParts)));
  const parts = Math.ceil(size / partBytes);
  const concurrency = Math.min(requested, size <= maxInFlightBytes ? parts : Math.floor(maxInFlightBytes / partBytes));
  if (concurrency < 1) throw new RangeError("S3 multipart byte budget cannot retain one complete part.");
  if (!native?.planS3Multipart) return { partBytes, parts, concurrency };

  // Version 1 carries size, preferred part size, retained-byte budget, and requested slots.
  const frame = new Uint8Array(27);
  const input = new DataView(frame.buffer);
  input.setUint8(0, 1);
  input.setBigUint64(1, BigInt(size), true);
  input.setBigUint64(9, BigInt(preferred), true);
  input.setBigUint64(17, BigInt(maxInFlightBytes), true);
  input.setUint16(25, Math.min(requested, S3_LIMITS.maxParts), true);
  const encoded = new Uint8Array(12);
  const status = native.planS3Multipart(frame, encoded);
  if (status !== 0) throw new RangeError(`Rust S3 multipart admission failed (${status}).`);
  const result = new DataView(encoded.buffer);
  if (
    result.getBigUint64(0, true) !== BigInt(partBytes) || result.getUint16(8, true) !== parts ||
    result.getUint16(10, true) !== concurrency
  ) throw new TypeError("Rust S3 multipart plan disagrees with the configured limits.");
  return {
    partBytes: Number(result.getBigUint64(0, true)),
    parts: result.getUint16(8, true),
    concurrency: result.getUint16(10, true),
  };
}
