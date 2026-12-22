/** Fast independent LZ4 blocks using one recent position per four-byte hash. @module */

/** Fixed per-writer scratch. Inputs and destinations remain caller-owned. */
export class Lz4MatchTable {
  #positions = new Int32Array(1 << 14);

  /**
   * Write a compressed block only if it is smaller than the original. Zero means the
   * destination is scratch and the caller should store the plaintext block instead.
   */
  encode(input: Uint8Array, output: Uint8Array): number {
    if (input.length < 13) return 0;
    const positions = this.#positions;
    positions.fill(-1);
    // Stop looking twelve bytes before EOF and always leave five bytes of final literals.
    const lastStart = input.length - 12;
    const lastEnd = input.length - 5;
    const ceiling = Math.min(output.length, input.length - 1);
    let cursor = 0, anchor = 0, written = 0;
    while (cursor <= lastStart) {
      const word = readWord(input, cursor);
      const slot = Math.imul(word, 0x9e3779b1) >>> 18;
      const previous = positions[slot]!;
      positions[slot] = cursor;
      const offset = cursor - previous;
      if (previous < 0 || offset > 65535 || word !== readWord(input, previous)) {
        cursor++;
        continue;
      }
      let match = 4;
      // Compare whole initialized lanes first. A final partial lane is compared bytewise.
      while (
        cursor + match <= lastEnd - 4 && readWord(input, cursor + match) === readWord(input, previous + match)
      ) match += 4;
      while (cursor + match < lastEnd && input[cursor + match] === input[previous + match]) match++;

      const literals = cursor - anchor;
      const extension = match - 4;
      const needed = 3 + extensionBytes(literals) + literals + extensionBytes(extension);
      if (needed > ceiling - written) return 0;
      output[written++] = Math.min(literals, 15) << 4 | Math.min(extension, 15);
      written = writeExtension(output, written, literals);
      output.set(input.subarray(anchor, cursor), written);
      written += literals;
      output[written++] = offset & 255;
      output[written++] = offset >>> 8;
      written = writeExtension(output, written, extension);
      cursor += match;
      anchor = cursor;
    }
    const tail = input.length - anchor;
    if (1 + extensionBytes(tail) + tail > ceiling - written) return 0;
    output[written++] = Math.min(tail, 15) << 4;
    written = writeExtension(output, written, tail);
    output.set(input.subarray(anchor), written);
    return written + tail;
  }
}

function readWord(bytes: Uint8Array, at: number): number {
  return bytes[at]! | bytes[at + 1]! << 8 | bytes[at + 2]! << 16 | bytes[at + 3]! << 24;
}

/** A saturated nibble always needs a terminating byte, including a zero at exact multiples of 255. */
function extensionBytes(length: number): number {
  return length < 15 ? 0 : Math.floor((length - 15) / 255) + 1;
}

function writeExtension(output: Uint8Array, at: number, length: number): number {
  if (length < 15) return at;
  length -= 15;
  while (length >= 255) {
    output[at++] = 255;
    length -= 255;
  }
  output[at++] = length;
  return at;
}
