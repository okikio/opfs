/** Bounded RFC 1951 fixed-code block candidate. @module */
import { distanceBases, distanceBits, lengthBases, lengthBits } from "./codes.ts";

/** Logical input block shared by the portable stream writer and the worker protocol. */
export const blockBytes = 16 * 1024;
/** One protocol batch admits at most eight logical blocks. */
export const fixedBatchBytes = 8 * blockBytes;

/** Determine the candidate count, including the terminal empty block at a boundary. */
export function fixedBatchBlocks(length: number, final: boolean): number {
  if (
    typeof final !== "boolean" || !Number.isInteger(length) || length < 0 ||
    (final ? length >= fixedBatchBytes : length !== fixedBatchBytes)
  ) {
    throw new RangeError("Invalid DEFLATE batch extent.");
  }
  return Math.floor(length / blockBytes) + Number(final);
}

/** RFC 1951 fixed literals use at most nine bits; a match costs less than its literals. */
export function fixedCapacity(plainBytes: number): number {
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

/** A fixed block starts at a local byte boundary and carries its unpadded final bits. */
export interface FixedCandidateType {
  /** Owned bytes containing the candidate fixed-Huffman encoding. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** Residual bits from the candidate, to be emitted into the enclosing bit stream. */
  readonly tail: number;
  /** Number of valid residual bits in the tail. */
  readonly width: number;
}

/** Upper bound for a batch with eight full packed candidates and their headers. */
export const fixedBatchCapacity = 8 * (fixedCapacity(blockBytes) + 4);

/** Read the compact candidate records from one owned copy of the completed batch. */
export function fixedRecords(
  packet: Uint8Array<ArrayBuffer>,
  sourceLength: number,
  count: number,
): FixedCandidateType[] {
  const blocks: FixedCandidateType[] = [];
  const data = new DataView(packet.buffer, packet.byteOffset, packet.length);
  let offset = 0;
  for (let index = 0; index < count; index++) {
    if (packet.length - offset < 4) throw new TypeError("Truncated DEFLATE batch record.");
    const length = data.getUint16(offset, true);
    const width = data.getUint8(offset + 2);
    const tail = data.getUint8(offset + 3);
    const plain = Math.min(blockBytes, sourceLength - index * blockBytes);
    offset += 4;
    if (
      length === 0 || length > Math.min(packet.length - offset, fixedCapacity(plain)) || width > 7 ||
      tail >= (1 << width)
    ) {
      throw new TypeError("Invalid DEFLATE batch record.");
    }
    blocks.push({ bytes: packet.subarray(offset, offset + length), width, tail });
    offset += length;
  }
  if (offset !== packet.length) throw new TypeError("Trailing DEFLATE batch bytes.");
  return blocks;
}

/** Count each partial byte once when its bits span two logical blocks. */
export function fitsFixed(plain: number, whole: number, pending: number, incoming: number): boolean {
  return whole + Number(pending !== 0) - Number(incoming !== 0) <= plain + 5;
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
    this.#scratch = new Uint8Array(fixedCapacity(blockBytes));
    const hashBits = Math.min(13, Math.ceil(Math.log2(Math.max(16, blockBytes))));
    this.#positions = new Uint16Array(1 << hashBits);
    this.#shift = 32 - hashBits;
  }

  /** Bytes preceding start are immutable history. They may be referenced but never emitted as literals. */
  write(input: Uint8Array, final: boolean, previous: number, width: number, start = 0) {
    this.#encode(input, final, previous, width, start);
    if (!fitsFixed(input.length - start, this.#written, this.#width, width)) return undefined;
    if (final && this.#width) {
      this.#scratch[this.#written++] = this.#tail;
      this.#tail = 0;
      this.#width = 0;
    }
    return this.#result();
  }

  /** Prepare a local block without final padding or a decision that depends on prior carry. */
  prepare(input: Uint8Array, final: boolean, history?: Uint8Array): FixedCandidateType {
    if (history?.length && input.length) {
      const combined = new Uint8Array(history.length + input.length);
      combined.set(history);
      combined.set(input, history.length);
      this.#encode(combined, final, 0, 0, history.length);
    } else {
      this.#encode(input, final, 0, 0);
    }
    return this.#result();
  }

  #result(): FixedCandidateType {
    return { bytes: this.#scratch.slice(0, this.#written), tail: this.#tail, width: this.#width };
  }

  #encode(input: Uint8Array, final: boolean, previous: number, width: number, start = 0): void {
    this.#positions.fill(0);
    this.#written = 0;
    this.#tail = previous;
    this.#width = width;
    this.#push(final ? 3 : 2, 3); // BTYPE=01, with BFINAL in the first bit.

    // Include triples that cross into plaintext so short-distance matches can overlap the dictionary boundary.
    for (let at = 0; at < start && at + 2 < input.length; at++) {
      this.#positions[hash(input, at, this.#shift)] = at + 1;
    }
    let at = start;
    while (at + 2 < input.length) {
      const key = hash(input, at, this.#shift);
      const from = this.#positions[key]! - 1;
      this.#positions[key] = at + 1;
      if (
        from >= 0 && (start === 0 || at - from <= 32768) && input[from] === input[at] &&
        input[from + 1] === input[at + 1] &&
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
