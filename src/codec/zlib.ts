/** Decode one bounded RFC 1950 member around the existing raw DEFLATE core. @module */
import { FormatError, invalid, unsupported } from "../format/error.ts";
import { createView } from "../format/field.ts";
import { readDeflate } from "./deflate.ts";

const MAX_MEMBER_BYTES = 64 * 1024;

/** Accumulate the Adler-32 words without narrowing the unsigned checksum. */
function adler32(bytes: Uint8Array): number {
  let low = 1;
  let high = 0;
  for (const byte of bytes) {
    low = (low + byte) % 65521;
    high = (high + low) % 65521;
  }
  return high * 65536 + low;
}

/**
 * Verify and decode a single 32 KiB-window zlib member without a preset dictionary.
 * The raw DEFLATE core bounds the packed extent and exact output separately.
 */
export function readZlib(bytes: Uint8Array, size: number, signal?: AbortSignal): Uint8Array {
  signal?.throwIfAborted();
  if (bytes.length < 6) throw invalid("Truncated zlib header or Adler-32 trailer.");
  if (bytes.length - 6 > MAX_MEMBER_BYTES || size > MAX_MEMBER_BYTES) {
    throw unsupported("Portable zlib limits compressed and decoded members to 64 KiB.");
  }
  const view = createView(bytes);
  const header = view.getUint16(0);
  const options = view.getUint8(1);
  if (header % 31 !== 0) throw invalid("Invalid zlib header check.");
  if (view.getUint8(0) !== 0x78 || (options & 0x20) !== 0) {
    throw unsupported("Portable zlib requires a 32 KiB DEFLATE window and no preset dictionary.");
  }
  const end = bytes.length - 4;
  const output = readDeflate(bytes.subarray(2, end), size, new Uint8Array(0), signal);
  if (adler32(output) !== view.getUint32(end)) {
    throw new FormatError("checksum-mismatch", "Zlib Adler-32 mismatch.");
  }
  signal?.throwIfAborted();
  return output;
}
