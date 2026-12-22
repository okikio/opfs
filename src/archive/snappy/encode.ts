/** Bounded raw Snappy encoding for the framed writer. @module */
import { createView } from "../../format/field.ts";

/** One recent position per four-byte hash. The table is reused between independent chunks. */
export class SnappyMatchTable {
  #positions = new Uint16Array(1 << 12);

  /**
   * Write a raw block only when it fits below the plaintext size. A zero result
   * leaves provisional scratch bytes and tells the caller to store the input.
   */
  encode(input: Uint8Array, output: Uint8Array): number {
    if (input.length < 8) return 0;
    const ceiling = Math.min(output.length, input.length - 1);
    if (ceiling < 3) return 0;
    const view = createView(input);
    const positions = this.#positions;
    positions.fill(0);
    let written = 0;
    // A framed block always fits a three-byte decoded-length preamble.
    let remaining = input.length;
    while (remaining >= 128) {
      output[written++] = (remaining & 127) | 128;
      remaining >>>= 7;
    }
    output[written++] = remaining;

    let cursor = 0, anchor = 0;
    while (cursor + 4 <= input.length) {
      const word = view.getUint32(cursor, true);
      const slot = Math.imul(word, 0x9e3779b1) >>> 20;
      const previous = positions[slot]! - 1;
      positions[slot] = cursor + 1;
      if (previous < 0 || view.getUint32(previous, true) !== word) {
        cursor++;
        continue;
      }
      let length = 4;
      while (
        cursor + length + 4 <= input.length &&
        view.getUint32(cursor + length, true) === view.getUint32(previous + length, true)
      ) length += 4;
      while (cursor + length < input.length && input[cursor + length] === input[previous + length]) length++;
      const distance = cursor - previous;
      written = literal(input, anchor, cursor, output, written, ceiling);
      if (written < 0) return 0;
      cursor += length;
      anchor = cursor;
      while (length > 0) {
        const count = Math.min(length, 64);
        if (count >= 4 && count <= 11 && distance < 2048) {
          if (ceiling - written < 2) return 0;
          output[written++] = 1 | ((count - 4) << 2) | ((distance >>> 8) << 5);
          output[written++] = distance & 255;
        } else {
          if (ceiling - written < 3) return 0;
          output[written++] = 2 | ((count - 1) << 2);
          output[written++] = distance & 255;
          output[written++] = distance >>> 8;
        }
        length -= count;
      }
    }
    return Math.max(0, literal(input, anchor, input.length, output, written, ceiling));
  }
}

/** Emit a non-empty literal after admitting its complete extent. */
function literal(
  input: Uint8Array,
  start: number,
  end: number,
  output: Uint8Array,
  at: number,
  ceiling: number,
): number {
  const length = end - start;
  if (!length) return at;
  const width = length <= 60 ? 0 : length <= 256 ? 1 : 2;
  if (1 + width + length > ceiling - at) return -1;
  const last = length - 1;
  output[at++] = (width ? 59 + width : last) << 2;
  if (width) output[at++] = last & 255;
  if (width === 2) output[at++] = last >>> 8;
  output.set(input.subarray(start, end), at);
  return at + length;
}
