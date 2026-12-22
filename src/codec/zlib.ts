/** Shared zlib header validation and Adler-32 for native and portable DEFLATE streams. @module */
import { isBytes, toView } from "../bytes.ts";
import { invalid, unsupported } from "../format/error.ts";

/** Return the largest permitted lookback, in bytes, from a validated RFC 1950 header. */
export function zlibWindow(method: number, flags: number, allowDictionary = false): number {
  const scale = method >>> 4;
  if ((method & 15) !== 8 || scale > 7 || ((method << 8) | flags) % 31 !== 0) {
    throw invalid("Invalid zlib header.");
  }
  if ((flags & 32) && !allowDictionary) throw unsupported("A preset zlib dictionary is required.");
  return 1 << (scale + 8);
}

/** Continue Adler-32 from the previous unsigned checksum, starting at one for the first span. */
export function adler32(bytes: Uint8Array, state: number): number {
  let low = state & 65535;
  let high = state >>> 16;
  // The sum of a run of up to 5552 bytes fits within uint32 before reduction.
  for (let offset = 0; offset < bytes.length; offset += 5552) {
    const end = Math.min(offset + 5552, bytes.length);
    for (let index = offset; index < end; index++) {
      low += bytes[index]!;
      high += low;
    }
    low %= 65521;
    high %= 65521;
  }
  return (high << 16 | low) >>> 0;
}

/** The whole-dictionary identifier and the only bytes a DEFLATE window can reference. */
export interface ZlibDictionaryType {
  /** Adler-32 of the complete preset dictionary, including bytes outside the retained history window. */
  readonly id: number;
  /** Owned suffix of the preset dictionary, limited to the DEFLATE history window. */
  readonly history: Uint8Array<ArrayBuffer>;
}

/** Borrow the full dictionary only for this call. Keep an owned copy of the 32 KiB suffix at most. */
export function prepareZlibDictionary(dictionary: Uint8Array): ZlibDictionaryType {
  if (!isBytes(dictionary)) throw new TypeError("The zlib dictionary must be readable bytes.");
  const bytes = toView(dictionary);
  return { id: adler32(bytes, 1), history: bytes.subarray(Math.max(0, bytes.length - 32768)).slice() };
}
