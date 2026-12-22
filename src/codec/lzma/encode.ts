/** Greedy LZMA1 writer for the fixed Lzip properties lc=3, lp=0, pb=2. @module */

const probabilityScale = 2048;
const normalizeAt = 1 << 24;
const wordRange = 2 ** 32;
const literalBase = 1846;
const matchLengthBase = 818;
const repeatLengthBase = 1332;
const maxMatch = 273;
const marker = 0xffff_ffff;

/** Encode bits while retaining any byte that a later carry can still change. */
class Range {
  #low = 0;
  #range = 0xffff_ffff;
  #cache = 0;
  #pending = 1;
  #probs = new Uint16Array(literalBase + 8 * 768).fill(probabilityScale / 2);
  #write: (byte: number) => void;

  constructor(write: (byte: number) => void) {
    this.#write = write;
  }

  bit(at: number, bit: number): void {
    const probability = this.#probs[at]!;
    const bound = (this.#range >>> 11) * probability;
    if (bit === 0) {
      this.#range = bound;
      this.#probs[at] = probability + ((probabilityScale - probability) >>> 5);
    } else {
      this.#low += bound;
      this.#range -= bound;
      this.#probs[at] = probability - (probability >>> 5);
    }
    this.#normalize();
  }

  /** Select probability nodes in stream order, which is least significant bit first for distance tails. */
  tree(base: number, count: number, value: number, reverse = false): void {
    let node = 1;
    for (let i = 0; i < count; i++) {
      const bit = (value >>> (reverse ? i : count - i - 1)) & 1;
      this.bit(base + node, bit);
      node = node * 2 + bit;
    }
  }

  direct(count: number, value: number): void {
    for (let i = count - 1; i >= 0; i--) {
      this.#range >>>= 1;
      if ((value >>> i) & 1) this.#low += this.#range;
      this.#normalize();
    }
  }

  finish(): void {
    // A decoder reads five initial bytes. Five shifts choose a terminal code
    // in the final interval and flush all pending carry bytes.
    for (let i = 0; i < 5; i++) this.#shift();
  }

  #normalize(): void {
    if (this.#range >= normalizeAt) return;
    this.#range *= 256;
    this.#shift();
  }

  #shift(): void {
    const word = this.#low >>> 0;
    const carry = Math.floor(this.#low / wordRange);
    // Low holds one 32-bit word and at most one carry, exactly in a Number.
    // A run of 0xff bytes must wait until the following byte resolves that carry.
    if (word < 0xff00_0000 || carry !== 0) {
      this.#write((this.#cache + carry) & 255);
      for (let i = 1; i < this.#pending; i++) this.#write((255 + carry) & 255);
      this.#pending = 0;
      this.#cache = word >>> 24;
    }
    this.#pending++;
    this.#low = (word & 0x00ff_ffff) * 256;
  }
}

/** Emit the packed match length minus two using the low, middle, or high tree. */
function lengthCode(range: Range, base: number, position: number, length: number): void {
  const value = length - 2;
  range.bit(base, Number(value >= 8));
  if (value < 8) {
    range.tree(base + 2 + position * 8, 3, value);
  } else {
    range.bit(base + 1, Number(value >= 16));
    if (value < 16) range.tree(base + 130 + position * 8, 3, value - 8);
    else range.tree(base + 258, 8, value - 16);
  }
}

/** Wire distances are zero-based. The final reserved distance ends the stream. */
function distanceCode(range: Range, length: number, distance: number): void {
  const high = 31 - Math.clz32(distance);
  const slot = distance < 4 ? distance : high * 2 + ((distance >>> (high - 1)) & 1);
  range.tree(432 + Math.min(length - 2, 3) * 64, 6, slot);
  if (slot < 4) return;
  const count = (slot >>> 1) - 1;
  const base = (2 + (slot & 1)) * 2 ** count;
  const tail = distance - base;
  if (slot < 14) {
    range.tree(688 + base - slot - 1, count, tail, true);
  } else {
    range.direct(count - 4, tail >>> 4);
    range.tree(802, 4, tail & 15, true);
  }
}

/** Encode a literal in the previous-byte context. After a match it also predicts from the latest distance. */
function literal(range: Range, input: Uint8Array, at: number, distance: number, predicted: boolean): void {
  const value = input[at]!;
  const base = literalBase + ((at === 0 ? 0 : input[at - 1]!) >>> 5) * 768;
  const match = predicted ? input[at - distance]! : 0;
  let node = 1;
  for (let shift = 7; shift >= 0; shift--) {
    const bit = (value >>> shift) & 1;
    const expected = (match >>> shift) & 1;
    range.bit(base + node + (predicted ? (1 + expected) * 256 : 0), bit);
    predicted &&= bit === expected;
    node = node * 2 + bit;
  }
}

/** Encode one independent member with a fixed 64 KiB match window and the required end marker. */
export function encodeLzipPayload(input: Uint8Array, write: (byte: number) => void): void {
  const range = new Range(write);
  // Tiny members do not need a full-window hash table.
  const hashBits = Math.min(14, Math.max(2, 32 - Math.clz32(input.length)));
  const recent = new Int32Array(1 << hashBits).fill(-1);
  const source = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const last = input.length - 4;
  let state = 0;
  let distance = 0;
  let at = 0;
  function remember(offset: number): number {
    const slot = Math.imul(source.getUint32(offset, true), 0x9e37_79b1) >>> (32 - hashBits);
    const previous = recent[slot]!;
    recent[slot] = offset;
    return previous;
  }
  while (at < input.length) {
    const previous = at <= last ? remember(at) : -1;
    const position = at & 3;
    const nextDistance = at - previous;
    if (previous >= 0 && nextDistance <= 65536 && source.getUint32(previous, true) === source.getUint32(at, true)) {
      const limit = Math.min(maxMatch, input.length - at);
      let length = 4;
      // Immutable input also permits validating matches that overlap their own decoded history.
      while (length < limit && input[previous + length] === input[at + length]) length++;
      range.bit(state * 16 + position, 1);
      if (distance === nextDistance) {
        range.bit(192 + state, 1);
        range.bit(204 + state, 0);
        range.bit(240 + state * 16 + position, 1);
        lengthCode(range, repeatLengthBase, position, length);
        state = state < 7 ? 8 : 11;
      } else {
        range.bit(192 + state, 0);
        lengthCode(range, matchLengthBase, position, length);
        distanceCode(range, length, nextDistance - 1);
        distance = nextDistance;
        state = state < 7 ? 7 : 10;
      }
      const end = at + length;
      for (at++; at < end && at <= last; at++) remember(at);
      at = end;
    } else {
      range.bit(state * 16 + position, 0);
      literal(range, input, at++, distance, state >= 7);
      state = state < 4 ? 0 : state < 10 ? state - 3 : state - 6;
    }
  }
  const position = at & 3;
  range.bit(state * 16 + position, 1);
  range.bit(192 + state, 0);
  lengthCode(range, matchLengthBase, position, 2);
  distanceCode(range, 2, marker);
  range.finish();
}
