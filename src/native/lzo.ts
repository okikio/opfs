/** The buffered LZO1X operations and their foreign status contract. @module */
import { isBytes, toView } from "../bytes.ts";
import { FormatError, invalid, unsupported } from "../format/error.ts";

/** Decode one complete block into an owned array of the exact requested length. */
export type LzoBlockRead = (source: Uint8Array, length: number) => Uint8Array<ArrayBuffer>;

/** Encode one version 0 block into an owned array within the output limit. */
export type LzoBlockWrite = (source: Uint8Array, limit: number) => Uint8Array<ArrayBuffer>;

const MAX_BYTES = 64 << 20;
const TERMINAL_BYTES = 3;

/** Bound the caller's extents before allocating linear memory. */
export function admitLzoBlock(source: Uint8Array, length: number): Uint8Array {
  if (!Number.isSafeInteger(length) || length < 0 || length > MAX_BYTES) {
    throw new RangeError("Invalid LZO1X destination extent.");
  }
  if (!isBytes(source)) throw new TypeError("LZO1X source must be readable bytes.");
  const bytes = toView(source);
  if (bytes.length > MAX_BYTES) checkLzoStatus(-10);
  return bytes;
}

/** Match the kernel's conservative bound, allowing tighter budgets through its counting pass. */
export function lzoCapacity(length: number, limit: number): number {
  if (limit < TERMINAL_BYTES) checkLzoStatus(-10);
  return Math.min(limit, length + Math.floor(length / 4) + 8);
}

/** Translate foreign statuses to the portable codec error vocabulary. */
export function checkLzoStatus(status: number): void {
  switch (status) {
    case 0:
      return;
    case -2:
      throw invalid("LZO1X decoded size differs from the destination.");
    case -10:
      throw new FormatError("budget-exceeded", "LZO1X block exceeds the binding limits.");
    case -11:
      throw invalid("Invalid LZO1X block.");
    case -14:
      throw unsupported("Unsupported LZO1X bitstream version.");
    default:
      throw new Error(`LZO1X binding returned unexpected status ${status}.`);
  }
}

/** Reject impossible foreign output lengths before copying bytes out of linear memory. */
export function checkLzoWritten(written: number, capacity: number): void {
  if (written < 0) checkLzoStatus(written);
  if (!Number.isInteger(written) || written < TERMINAL_BYTES || written > capacity) {
    throw new TypeError("Invalid native LZO1X block width.");
  }
}
