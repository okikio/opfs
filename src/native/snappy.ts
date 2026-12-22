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
    case -10:
      throw new FormatError("budget-exceeded", "Snappy chunk exceeded the binding limit.");
    case -11:
      throw invalid("Invalid Snappy chunk or block.");
    case -12:
      throw invalid("Snappy chunk CRC32C mismatch.");
    default:
      throw new Error(`Snappy binding returned unexpected status ${status}.`);
  }
}
