import { isBytes, toView } from "../bytes.ts";
import { FormatError } from "../format/error.ts";

/** Maximum returned bytes for the buffered Cargo profile. */
export const maxXzBufferedOutputBytes = 16 * 1024 * 1024;

/** Applies the buffered Cargo profile limits before allocating across a binding. */
export function admitXz(source: Uint8Array, offset: number, length: number): Uint8Array {
  if (!isBytes(source)) throw new TypeError("XZ input must be readable bytes.");
  const bytes = toView(source);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 0) {
    throw new RangeError("Invalid XZ range.");
  }
  if (bytes.length > 32 * 1024 * 1024 || length > maxXzBufferedOutputBytes) {
    throw new FormatError("budget-exceeded", "XZ input or output exceeds the buffered profile.");
  }
  return bytes;
}

/** Converts the statuses in crates/core/src/xz.rs to the portable archive errors. */
export function checkXzStatus(status: number): void {
  switch (status) {
    case 0:
      return;
    case -16:
      throw new FormatError("invalid-archive", "Invalid XZ stream or block.");
    case -17:
      throw new FormatError("unsupported-profile", "XZ stream uses features outside the buffered profile.");
    case -18:
      throw new FormatError("checksum-mismatch", "XZ stream or block check did not match.");
    case -19:
      throw new FormatError("budget-exceeded", "XZ decoding exceeded a buffered profile limit.");
    case -20:
      throw new RangeError("XZ range lies outside the stream.");
    default:
      throw new Error(`XZ binding failed with status ${status}.`);
  }
}
