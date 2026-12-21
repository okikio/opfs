/** Bounded RFC 1951 fixed-code block candidate. @module */
import { distanceBases, distanceBits, lengthBases, lengthBits } from "./codes.ts";

/** RFC 1951 fixed literals use at most nine bits; a match costs less than its literals. */
function capacity(plainBytes: number): number {
  return Math.ceil((9 * plainBytes + 17) / 8);
}

/** Reverse a Huffman code for the little-endian bit accumulator. */
function reverse(code: number, width: number): number {
  let bits = 0;
  for (let i = 0; i < width; i++) {
    bits = (bits << 1) | (code & 1);
    code >>>= 1;
  }
  return bits;
}

/** Store code width in the low four bits so emitting a token needs one lookup. */
function fixed(symbol: number): number {
  if (symbol < 144) return (reverse(0x30 + symbol, 8) << 4) | 8;
  if (symbol < 256) return (reverse(0x190 + symbol - 144, 9) << 4) | 9;
  if (symbol < 280) return (reverse(symbol - 256, 7) << 4) | 7;
  return (reverse(0xc0 + symbol - 280, 8) << 4) | 8;
}

/** Find the code whose base is the greatest value that does not exceed the field. */
function range(bases: readonly number[], value: number): number {
  let low = 0;
  let high = bases.length;
  while (high - low > 1) {
    const middle = (low + high) >>> 1;
    if (bases[middle]! <= value) low = middle;
    else high = middle;
  }
  return low;
}

/** One recent candidate per three-byte hash keeps work bounded even on collisions. */
function hash(bytes: Uint8Array, at: number, shift: number): number {
  const prefix = (bytes[at]! << 16) | (bytes[at + 1]! << 8) | bytes[at + 2]!;
  return Math.imul(prefix, 0x9e3779b1) >>> shift;
}

let fixedCodes: Uint16Array | undefined;

/**
 * Try one fixed block. The scratch and hash table are reused, and no output refers to either.
 * The accepted block can end mid-byte. Its caller keeps that prefix for the next block.
 */
export class FixedBlock {
  readonly #scratch: Uint8Array<ArrayBuffer>;
  readonly #positions: Uint16Array;
  readonly #shift: number;
  readonly #fixed = fixedCodes ??= Uint16Array.from({ length: 286 }, (_, symbol) => fixed(symbol));
  #written = 0;
  #tail = 0;
  #width = 0;

  /** The caller never offers more than one logical block. Offsets fit in u16. */
  constructor(blockBytes: number) {
    this.#scratch = new Uint8Array(capacity(blockBytes));
    const hashBits = Math.min(13, Math.ceil(Math.log2(Math.max(16, blockBytes))));
    this.#positions = new Uint16Array(1 << hashBits);
    this.#shift = 32 - hashBits;
  }

  write(input: Uint8Array, final: boolean, previous: number, width: number) {
    this.#positions.fill(0);
    this.#written = 0;
    this.#tail = previous;
    this.#width = width;
    this.#push(final ? 3 : 2, 3); // BTYPE=01, with BFINAL in the first bit.

    let at = 0;
    while (at + 2 < input.length) {
      const key = hash(input, at, this.#shift);
      const from = this.#positions[key]! - 1;
      this.#positions[key] = at + 1;
      if (
        from >= 0 && input[from] === input[at] && input[from + 1] === input[at + 1] &&
        input[from + 2] === input[at + 2]
      ) {
        const maximum = Math.min(258, input.length - at);
        let count = 3;
        while (count < maximum && input[from + count] === input[at + count]) count++;
        const distance = at - from;
        const lengthCode = range(lengthBases, count);
        const distanceCode = range(distanceBases, distance);
        const extra = distanceBits(distanceCode);
        const code = this.#fixed[257 + lengthCode]!;
        // A short, distant match can cost more than its literals.
        if ((code & 15) + lengthBits[lengthCode]! + 5 + extra <= count * 8) {
          this.#push(code >>> 4, code & 15);
          this.#push(count - lengthBases[lengthCode]!, lengthBits[lengthCode]!);
          this.#push(reverse(distanceCode, 5), 5);
          this.#push(distance - distanceBases[distanceCode]!, extra);
          at += count;
          // Retain a nearby candidate for the symbol following this match.
          if (at + 1 < input.length) this.#positions[hash(input, at - 1, this.#shift)] = at;
          continue;
        }
      }
      this.#literal(input[at++]!);
    }
    while (at < input.length) this.#literal(input[at++]!);
    this.#literal(256);

    // Count a partial byte once even when its contents span two logical blocks.
    const extraByte = Number(this.#width !== 0);
    if (this.#written + extraByte - Number(width !== 0) > input.length + 5) return undefined;
    if (final && extraByte) {
      this.#scratch[this.#written++] = this.#tail;
      this.#tail = 0;
      this.#width = 0;
    }
    return { bytes: this.#scratch.slice(0, this.#written), tail: this.#tail, width: this.#width };
  }

  #literal(symbol: number): void {
    const code = this.#fixed[symbol]!;
    this.#push(code >>> 4, code & 15);
  }

  /** Integers arrive low-bit first. Any partial byte carries into the next field or block. */
  #push(bits: number, width: number): void {
    this.#tail |= bits << this.#width;
    this.#width += width;
    while (this.#width >= 8) {
      this.#scratch[this.#written++] = this.#tail;
      this.#tail >>>= 8;
      this.#width -= 8;
    }
  }
}
