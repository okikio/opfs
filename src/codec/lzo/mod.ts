/** Raw LZO1X blocks with bounded input windows and a rolling history. @module */
import { concat } from "@std/bytes/concat";
import { raceAbort } from "../../cancellation.ts";
import { FormatBudget, type FormatLimitsType } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import type { ByteSource } from "../../source.ts";
export { encodeLzo1x, type Lzo1xWriteOptionsType } from "./write.ts";

// The farthest LZO1X reference is 49,151 bytes. A power-of-two ring
// keeps all live history and lets the decoder emit owned output chunks.
const ringBytes = 1 << 16;
const mask = ringBytes - 1;
const inputWindow = 32768;
const bufferedBytes = 64 << 20;

/** Bounds one raw LZO1X block read. The surrounding format owns framing and any checksum. */
export interface Lzo1xReadOptionsType extends FormatLimitsType {
  /** Expected plaintext length when supplied by the enclosing format. */
  readonly decodedBytes?: number;
  /** Returned bytes per chunk, from 1 to 65,536. Defaults to 32 KiB. */
  readonly chunkBytes?: number;
  /** Maximum bytes per source read, from 1 to 32 KiB. Defaults to 32 KiB. */
  readonly readBytes?: number;
  /** Interrupt pending source reads and stop decoding before publishing more bytes. */
  readonly signal?: AbortSignal;
}

/** Own the current source window because the next provider read may reuse its returned view. */
class Cursor {
  #budget: FormatBudget;
  #signal: AbortSignal | undefined;
  #size: number;
  #readBytes: number;
  #bytes: Uint8Array<ArrayBuffer>;
  #at = 0;
  #end = 0;
  #offset = 0;

  constructor(budget: FormatBudget, size: number, readBytes: number, signal: AbortSignal | undefined) {
    this.#budget = budget;
    this.#size = size;
    this.#readBytes = readBytes;
    this.#signal = signal;
    this.#bytes = new Uint8Array(readBytes + 3);
  }

  get available(): number {
    return this.#end - this.#at;
  }

  get remaining(): number {
    return this.#size - this.#offset + this.available;
  }

  async ensure(count: number): Promise<void> {
    if (count > this.remaining) throw invalid("Truncated LZO1X block.");
    if (this.available >= count) return;
    this.#bytes.copyWithin(0, this.#at, this.#end);
    this.#end = this.available;
    this.#at = 0;
    while (this.available < count) {
      const length = Math.min(this.#readBytes, this.#size - this.#offset);
      const read = this.#budget.read(this.#offset, length);
      const bytes = await (this.#signal ? raceAbort(read, this.#signal) : read);
      this.#bytes.set(bytes, this.#end);
      this.#end += length;
      this.#offset += length;
    }
  }

  byte(): number {
    return this.#bytes[this.#at++]!;
  }

  word(): number {
    return this.byte() | (this.byte() << 8);
  }

  peekWord(): number {
    return this.#bytes[this.#at]! | (this.#bytes[this.#at + 1]! << 8);
  }

  /** Returned view expires at the next refill. The decoder copies it before yielding. */
  take(length: number): Uint8Array {
    const at = this.#at;
    this.#at += length;
    return this.#bytes.subarray(at, this.#at);
  }

  /** A zero length field extends the operand by base, each zero byte, then its nonzero terminator. */
  async extend(base: number, remaining: number): Promise<number> {
    let length = base;
    for (;;) {
      if (!this.available) await this.ensure(1);
      const part = this.byte();
      const next = part || 255;
      if (next > remaining - length) throw new FormatError("budget-exceeded", "LZO1X length exceeds the decode limit.");
      length += next;
      if (part !== 0) return length;
    }
  }
}

/**
 * Yield owned plaintext chunks from exactly one raw LZO1X block. Supports
 * legacy blocks and the version 1 zero-run extension. A completed iteration
 * verifies the end marker, source extent, and optional plaintext size.
 * A consumer that requires an atomic result can use `decodeLzo1x`.
 */
export async function* readLzo1x(
  source: ByteSource,
  { decodedBytes, chunkBytes = inputWindow, readBytes = inputWindow, signal, ...limits }: Lzo1xReadOptionsType = {},
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted();
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > ringBytes) {
    throw new RangeError("Invalid LZO1X output chunk size.");
  }
  if (!Number.isInteger(readBytes) || readBytes < 1 || readBytes > inputWindow) {
    throw new RangeError("Invalid LZO1X input window size.");
  }
  if (decodedBytes !== undefined && (!Number.isSafeInteger(decodedBytes) || decodedBytes < 0)) {
    throw new RangeError("Invalid LZO1X plaintext size.");
  }
  const { size, stability } = source;
  if (stability !== "immutable" && stability !== "provider" && stability !== "caller") {
    throw new TypeError("LZO1X requires a stable byte source.");
  }
  const budget = new FormatBudget({ size, stability, read: source.read.bind(source) }, limits, signal);
  const maximum = Math.min(budget.limits.maxDecodedBytes, budget.limits.maxOutputBytes);
  if (size > budget.limits.maxSourceBytes || (decodedBytes !== undefined && decodedBytes > maximum)) {
    throw new FormatError("budget-exceeded", "LZO1X block exceeds the declared limits.");
  }
  const cursor = new Cursor(budget, size, readBytes, signal);
  const ring = new Uint8Array(ringBytes);
  let position = 0;
  let published = 0;

  /** Emit each sealed, nonoverlapping view as owned bytes, including across a ring wrap. */
  function publish(): Uint8Array<ArrayBuffer> {
    const count = position - published;
    const start = published & mask;
    const first = Math.min(count, ringBytes - start);
    const output = new Uint8Array(count);
    output.set(ring.subarray(start, start + first));
    if (first < count) output.set(ring.subarray(0, count - first), first);
    published = position;
    return output;
  }

  // A leading 0x11 in a three-byte block is the legacy end marker.
  // An explicit version prefix has at least two bytes in addition to that marker.
  await cursor.ensure(3);
  let opcode = cursor.byte();
  let rle = false;
  if (opcode === 17 && size >= 5) {
    const version = cursor.byte();
    if (version !== 0 && version !== 1) throw unsupported("Unsupported LZO1X bitstream version.");
    rle = version === 1;
    opcode = cursor.byte();
  }
  let state = 0;
  let initial = true;
  for (;;) {
    let count: number;
    let distance = 0;
    let literals = 0;
    let zeroes = false;
    const room = Math.min(maximum, decodedBytes ?? maximum) - position;
    if (initial && opcode > 17) {
      literals = opcode - 17;
      count = 0;
      state = Math.min(literals, 4);
    } else if (opcode < 16 && state === 0) {
      literals = opcode === 0 ? await cursor.extend(18, room) : opcode + 3;
      count = 0;
      state = 4;
    } else if (opcode < 16 || opcode >= 64) {
      if (!cursor.available) await cursor.ensure(1);
      const high = cursor.byte();
      literals = opcode & 3;
      if (opcode < 16) {
        count = state === 4 ? 3 : 2;
        distance = (high << 2) + (opcode >> 2) + (state === 4 ? 2049 : 1);
      } else {
        count = (opcode >> 5) + 1;
        distance = (high << 3) + ((opcode >> 2) & 7) + 1;
      }
      state = literals;
    } else {
      if (cursor.available < 2) await cursor.ensure(2);
      const far = opcode < 32;
      // A version 1 zero-run uses the far-match family with both distance fields set.
      if (rle && (opcode & 248) === 24 && (cursor.peekWord() & 0xfffc) === 0xfffc) {
        literals = cursor.word() & 3;
        if (!cursor.available) await cursor.ensure(1);
        count = ((cursor.byte() << 3) | (opcode & 7)) + 4;
        zeroes = true;
      } else {
        const field = opcode & (far ? 7 : 31);
        count = field === 0 ? await cursor.extend(far ? 9 : 33, room) : field + 2;
        if (cursor.available < 2) await cursor.ensure(2);
        const operand = cursor.word();
        const offset = (operand >> 2) + (far ? (opcode & 8) << 11 : 0);
        if (far && offset === 0) {
          if (count !== 3 || cursor.remaining !== 0) throw invalid("Invalid LZO1X end marker or trailing bytes.");
          if (decodedBytes !== undefined && position !== decodedBytes) throw invalid("LZO1X plaintext size differs.");
          signal?.throwIfAborted();
          if (position > published) yield publish();
          return;
        }
        distance = offset + (far ? 16384 : 1);
        literals = operand & 3;
      }
      state = literals;
    }

    if (distance > position) throw invalid("LZO1X match exceeds available history.");
    if (literals > cursor.remaining) throw invalid("Truncated LZO1X literal run.");
    const total = count + literals;
    if (decodedBytes !== undefined && total > decodedBytes - position) throw invalid("LZO1X plaintext size differs.");
    budget.decoded(total);
    budget.output(total);
    while (count > 0 || literals > 0) {
      signal?.throwIfAborted();
      const at = position & mask;
      const space = Math.min(ringBytes - at, chunkBytes - (position - published));
      let width: number;
      if (count > 0) {
        width = Math.min(count, space);
        if (zeroes) ring.fill(0, at, at + width);
        else {
          // Overlapping references can read bytes produced by this same match.
          for (let i = 0; i < width; i++) ring[at + i] = ring[(position - distance + i) & mask]!;
        }
        count -= width;
      } else {
        if (!cursor.available) await cursor.ensure(1);
        width = Math.min(literals, space, cursor.available);
        ring.set(cursor.take(width), at);
        literals -= width;
      }
      position += width;
      if (position - published === chunkBytes) yield publish();
    }
    initial = false;
    if (!cursor.available) await cursor.ensure(1);
    opcode = cursor.byte();
  }
}

/** Decode and validate the complete block before returning up to 64 MiB of owned plaintext. */
export async function decodeLzo1x(
  source: ByteSource,
  options: Omit<Lzo1xReadOptionsType, "chunkBytes"> = {},
): Promise<Uint8Array<ArrayBuffer>> {
  options.signal?.throwIfAborted();
  if (options.maxOutputBytes !== undefined && options.maxOutputBytes > bufferedBytes) {
    throw new RangeError("LZO1X buffered output is capped at 64 MiB.");
  }
  // Callers never see intermediate chunks. Fix their size so a tiny stream
  // setting cannot cause the buffered operation to retain an allocation per byte.
  const chunks = await Array.fromAsync(readLzo1x(source, { ...options, chunkBytes: ringBytes }));
  return chunks.length === 1 ? chunks[0]! : concat(chunks);
}
