/** The buffered Lzip member operation and its foreign status contract. @module */
import { isBytes, toView } from "../bytes.ts";
import { FormatError, invalid, unsupported } from "../format/error.ts";

/** Decode a complete member with an exact caller-admitted output length. */
export type LzipMemberRead = (source: Uint8Array, length: number) => Uint8Array<ArrayBuffer>;

export const lzipBufferedBytes: number = 64 * 1024 * 1024;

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
