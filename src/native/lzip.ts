/** The buffered Lzip member operation and its foreign status contract. @module */
import { isBytes, toView } from "../bytes.ts";
import { FormatError, invalid, unsupported } from "../format/error.ts";

/** Decode a complete member with an exact caller-admitted output length. */
export type LzipMemberRead = (source: Uint8Array, length: number) => Uint8Array<ArrayBuffer>;

/** Encode one owned member within the admitted output capacity. */
export type LzipMemberWrite = (source: Uint8Array, capacity: number) => Uint8Array<ArrayBuffer>;

export const lzipBufferedBytes: number = 64 * 1024 * 1024;
export const lzipMemberInputBytes = 8 << 20;
export const lzipMinimumBytes = 36;

/** Validate the packed extent before an adapter copies or lends it to the host. */
export function admitLzipBytes(source: Uint8Array): Uint8Array {
  if (!isBytes(source)) throw new TypeError("Lzip member must be readable bytes.");
  const bytes = toView(source);
  if (bytes.length > lzipBufferedBytes) throw new FormatError("budget-exceeded", "Lzip member exceeds the input cap.");
  return bytes;
}

export function checkLzipLength(length: number): void {
  if (!Number.isSafeInteger(length) || length < 0 || length > lzipBufferedBytes) {
    throw new RangeError("Invalid Lzip destination length.");
  }
}

/** Bound a foreign write before allocating or lending memory to the host. */
export function admitLzipWrite(source: Uint8Array, limit: number): { bytes: Uint8Array; capacity: number } {
  checkLzipLength(limit);
  if (!isBytes(source)) throw new TypeError("Lzip source must be readable bytes.");
  const bytes = toView(source);
  if (bytes.length > lzipMemberInputBytes || limit < lzipMinimumBytes) checkLzipWriteStatus(-10);
  return { bytes, capacity: lzipWriteCapacity(bytes.length, limit) };
}

/** Bound the encoded extent of one admitted plaintext span. */
export function lzipWriteCapacity(length: number, limit: number): number {
  // The encoder makes at most nine range-coder decisions per input byte.
  // Each can emit at most one byte on average across a pending carry run.
  // Reserve 42 more for the end marker, five final shifts and 26 framing bytes.
  return Math.min(limit, lzipBufferedBytes, 9 * length + 73);
}

/** Map output capacity and allocation refusals to the archive writer's budget error. */
export function checkLzipWriteStatus(status: number): void {
  if (status === -10) throw new FormatError("budget-exceeded", "Lzip member exceeds the native write limits.");
  if (status !== 0) throw new Error(`Lzip writer returned unexpected status ${status}.`);
}

/** Reject an invalid output extent before exposing bytes to the caller. */
export function checkLzipWritten(written: number, capacity: number): void {
  if (!Number.isInteger(written) || written < lzipMinimumBytes || written > capacity) {
    throw new TypeError("Invalid native Lzip member width.");
  }
}

/** Translate the Rust binding's status into the archive reader's error vocabulary. */
export function checkLzipStatus(status: number): void {
  switch (status) {
    case 0:
      return;
    case -2:
      throw invalid("Lzip decoded size differs from the destination.");
    case -10:
      throw new FormatError("budget-exceeded", "Lzip decoder exceeded its binding limits.");
    case -11:
      throw invalid("Invalid Lzip framing or LZMA payload.");
    case -12:
      throw new FormatError("checksum-mismatch", "Lzip CRC32 mismatch.");
    case -14:
      throw unsupported("Only Lzip member version 1 is supported.");
    default:
      throw new Error(`Lzip binding returned unexpected status ${status}.`);
  }
}
