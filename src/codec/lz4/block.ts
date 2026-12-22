/**
 * The LZ4 block decoder and XXH32 in TypeScript: the two loops that `mod.ts` calls for each block.
 *
 * `crates/core/src/lz4.rs` is the native twin of this file. Both report a bad block by a code into
 * {@link LZ4_ERRORS}, so a decoder that uses a Wasm, Node-API or C ABI kernel throws the same `FormatError` with the
 * same message as one that uses these functions.
 *
 * @module
 */
import { invalid } from "../../format/error.ts";
import type { FormatError } from "../../format/error.ts";

/** Largest declared member block size in the modern LZ4 frame format. */
export const LZ4_BLOCK_MAXIMUM = 4 * 1024 * 1024;

/** The LZ4Demo framing predates modern descriptors and uses a fixed 8 MiB block. */
export const LZ4_LEGACY_BLOCK_BYTES = 8 * 1024 * 1024;
export const LZ4_LEGACY_MAGIC = 0x184c2102;
/** liblz4's compression bound for one full legacy block, including literal length extensions. */
export const LZ4_LEGACY_PACKED_MAXIMUM = LZ4_LEGACY_BLOCK_BYTES + Math.floor(LZ4_LEGACY_BLOCK_BYTES / 255) + 16;

/**
 * The message of each block error code. The index is the code that `crates/core/src/lz4.rs` reports as `Lz4Error`;
 * code 9 only means that a host passed an output of the wrong size.
 */
export const LZ4_ERRORS: readonly string[] = Object.freeze([
  "",
  "LZ4 extended length is truncated.",
  "LZ4 length exceeds block maximum.",
  "LZ4 literal extent exceeds block.",
  "LZ4 match offset is truncated.",
  "LZ4 match offset exceeds available history.",
  "LZ4 match exceeds block maximum.",
  "LZ4 block ends with a match rather than a literal sequence.",
  "LZ4 block violates terminal literal/match constraints.",
  "LZ4 kernel output size differs from the measured block.",
]);

/** The `FormatError` for block error `code`, as the TypeScript and native kernels throw it. */
export function blockError(code: number): FormatError {
  return invalid(LZ4_ERRORS[code] ?? `LZ4 kernel returned unknown status ${code}.`);
}

/** Walk bounded token bytes twice: the measuring pass validates references and terminal constraints without expanding matches. */
export function sequences(
  input: Uint8Array,
  history: number,
  maximum: number,
  output?: Uint8Array,
  previous?: Uint8Array,
): number {
  let at = 0;
  let position = 0;
  let lastMatch = -1;
  let lastLiterals = 0;
  const length = (base: number): number => {
    let value = base;
    if (base === 15) {
      let extra = 255;
      while (extra === 255) {
        if (at === input.length) throw blockError(1);
        extra = input[at++]!;
        if (extra > maximum - value) throw blockError(2);
        value += extra;
      }
    }
    return value;
  };
  while (at < input.length) {
    const token = input[at++]!;
    const literals = length(token >>> 4);
    if (literals > input.length - at || literals > maximum - position) {
      throw blockError(3);
    }
    if (output) output.set(input.subarray(at, at + literals), position);
    at += literals;
    position += literals;
    lastLiterals = literals;
    if (at === input.length) break;
    if (input.length - at < 2) throw blockError(4);
    const offset = input[at]! | input[at + 1]! << 8;
    at += 2;
    if (!offset || offset > history + position) throw blockError(5);
    const match = length(token & 15) + 4;
    if (match > maximum - position) throw blockError(6);
    lastMatch = position;
    if (output) {
      for (let index = 0; index < match; index++) {
        const from = position + index - offset;
        output[position + index] = from < 0 ? previous![history + from]! : output[from]!;
      }
    }
    position += match;
    if (at === input.length) throw blockError(7);
  }
  if (!input.length || (lastMatch >= 0 && (lastLiterals < 5 || position - lastMatch < 12))) {
    throw blockError(8);
  }
  return position;
}
/** Returns the decoded size of one block without writing it, and fails above `maximum`. */
export function measureBlock(input: Uint8Array, history: number, maximum: number): number {
  return sequences(input, history, maximum);
}
/** Decodes one block after the `history` bytes that its matches can refer to. */
export function decodeBlock(input: Uint8Array, history: Uint8Array, length: number): Uint8Array {
  const output = new Uint8Array(length);
  sequences(input, history.length, length, output, history);
  return output;
}

/** The five xxHash32 primes. */
const P1 = 0x9e3779b1, P2 = 0x85ebca77, P3 = 0xc2b2ae3d, P4 = 0x27d4eb2f, P5 = 0x165667b1;
/** Rotates a 32-bit value left by `bits`. */
const rotate = (value: number, bits: number): number => value << bits | value >>> (32 - bits);
/** One xxHash32 accumulator round. */
const round = (value: number, lane: number): number => Math.imul(rotate((value + Math.imul(lane, P2)) | 0, 13), P1);
/** Reads a little-endian 32-bit lane. */
const lane = (bytes: Uint8Array, at: number): number =>
  bytes[at]! | bytes[at + 1]! << 8 | bytes[at + 2]! << 16 | bytes[at + 3]! << 24;

/** Pure incremental XXH32, seed zero; sixteen-byte stripes plus a bounded tail. Integer products wrap modulo 2^32. */
export class XxHash32 {
  #first = (P1 + P2) | 0;
  #second = P2;
  #third = 0;
  #fourth = -P1;
  #total = 0;
  #tail = new Uint8Array(16);
  #length = 0;
  /** Starts a new message. */
  reset(): void {
    this.#first = (P1 + P2) | 0;
    this.#second = P2;
    this.#third = 0;
    this.#fourth = -P1;
    this.#total = 0;
    this.#length = 0;
  }
  #stripe(bytes: Uint8Array, at: number): void {
    this.#first = round(this.#first, lane(bytes, at));
    this.#second = round(this.#second, lane(bytes, at + 4));
    this.#third = round(this.#third, lane(bytes, at + 8));
    this.#fourth = round(this.#fourth, lane(bytes, at + 12));
  }
  update(bytes: Uint8Array): void {
    this.#total += bytes.length;
    let at = 0;
    if (this.#length) {
      const take = Math.min(16 - this.#length, bytes.length);
      this.#tail.set(bytes.subarray(0, take), this.#length);
      this.#length += take;
      at += take;
      if (this.#length === 16) {
        this.#stripe(this.#tail, 0);
        this.#length = 0;
      }
    }
    while (at <= bytes.length - 16) {
      this.#stripe(bytes, at);
      at += 16;
    }
    if (at < bytes.length) {
      this.#tail.set(bytes.subarray(at));
      this.#length = bytes.length - at;
    }
  }
  digest(): number {
    let hash = this.#total >= 16
      ? rotate(this.#first, 1) + rotate(this.#second, 7) + rotate(this.#third, 12) + rotate(this.#fourth, 18)
      : P5;
    hash = (hash + this.#total) | 0;
    let at = 0;
    for (; at <= this.#length - 4; at += 4) {
      hash = Math.imul(rotate((hash + Math.imul(lane(this.#tail, at), P3)) | 0, 17), P4);
    }
    for (; at < this.#length; at++) hash = Math.imul(rotate((hash + Math.imul(this.#tail[at]!, P5)) | 0, 11), P1);
    hash ^= hash >>> 15;
    hash = Math.imul(hash, P2);
    hash ^= hash >>> 13;
    hash = Math.imul(hash, P3);
    hash ^= hash >>> 16;
    return hash >>> 0;
  }
}
/** Returns the xxHash32 of the bytes with seed 0, as LZ4 frame checksums use it. */
export function hash32(bytes: Uint8Array): number {
  const hash = new XxHash32();
  hash.update(bytes);
  return hash.digest();
}
