/** Fast independent LZ4 blocks using one recent position per four-byte hash. @module */

const empty = new Uint8Array();

/** Fixed per-writer scratch. Inputs and destinations remain caller-owned. */
export class Lz4MatchTable {
  #positions = new Int32Array(1 << 14);

  /**
   * Write a compressed block only if it is smaller than the original. Zero means the
   * destination is scratch and the caller should store the plaintext block instead.
   * The optional preset supplies initial history for this block only.
   */
  encode(input: Uint8Array, output: Uint8Array, dictionary: Uint8Array = empty): number {
    if (input.length < 13) return 0;
    const positions = this.#positions;
    positions.fill(-1);
    const history = dictionary.length > 65536 ? dictionary.subarray(dictionary.length - 65536) : dictionary;
    const start = history.length;
    for (let at = 0; at + 4 <= start; at++) positions[slotFor(readWord(history, at))] = at;
    // Stop looking twelve bytes before EOF and always leave five bytes of final literals.
    const lastStart = input.length - 12;
    const lastEnd = input.length - 5;
    const ceiling = Math.min(output.length, input.length - 1);
    let cursor = 0, anchor = 0, written = 0;
    while (cursor <= lastStart) {
      const word = readWord(input, cursor);
      const slot = slotFor(word);
      const previous = positions[slot]!;
      positions[slot] = start + cursor;
      const offset = start + cursor - previous;
      const preset = previous < start;
      if (
        previous < 0 || offset > 65535 ||
        word !== readWord(preset ? history : input, preset ? previous : previous - start)
      ) {
        cursor++;
        continue;
      }
      let match = 4;
      let reference = previous + match;
      if (reference < start) {
        const count = Math.min(lastEnd - cursor - match, start - reference);
        const same = prefix(input, cursor + match, history, reference, count);
        match += same;
        reference += same;
      }
      // A match can reach the end of the preset and continue from the current block.
      if (reference >= start) {
        match += prefix(input, cursor + match, input, reference - start, lastEnd - cursor - match);
      }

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

function slotFor(word: number): number {
  return Math.imul(word, 0x9e3779b1) >>> 18;
}

/** Compare only initialized bytes, including when two immutable input ranges overlap. */
function prefix(left: Uint8Array, at: number, right: Uint8Array, from: number, limit: number): number {
  let length = 0;
  while (length + 4 <= limit && readWord(left, at + length) === readWord(right, from + length)) length += 4;
  while (length < limit && left[at + length] === right[from + length]) length++;
  return length;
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

/** Size of a compressed block consisting of one final literal sequence. */
export function literalBlockBytes(length: number): number {
  return 1 + extensionBytes(length) + length;
}

/** Write a final literal sequence to an admitted destination of exactly the required size. */
export function writeLiteralBlock(input: Uint8Array, output: Uint8Array): void {
  output[0] = Math.min(15, input.length) << 4;
  output.set(input, writeExtension(output, 1, input.length));
}
