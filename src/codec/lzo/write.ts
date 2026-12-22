/** Portable version 0 LZO1X encoding with an exact terminal marker. @module */
import { isBytes, toRequestBytes, toView } from "../../bytes.ts";
import { FormatError } from "../../format/error.ts";

const maximumSourceBytes = 64 << 20;
const maximumDistance = 49151;

/** Bounds one synchronous version 0 block encode. Successful output contains the complete terminal marker. */
export interface Lzo1xWriteOptionsType {
  /** Maximum encoded bytes. Defaults to 64 MiB. */
  readonly maxOutputBytes?: number;
  /** Refuse an already-cancelled encode and check at operation boundaries. */
  readonly signal?: AbortSignal;
}

/** Stages at most the admitted extent. Short output leaves no publicly visible prefix. */
class Output {
  bytes: Uint8Array<ArrayBuffer>;
  length = 0;
  #maximum: number;

  constructor(maximum: number, plaintext: number) {
    this.#maximum = maximum;
    this.bytes = new Uint8Array(Math.min(maximum, plaintext + 3, 65536));
  }

  #reserve(length: number): void {
    const extent = this.length + length;
    if (extent > this.#maximum) throw new FormatError("budget-exceeded", "LZO1X encoded output exceeds the limit.");
    if (extent <= this.bytes.length) return;
    const next = new Uint8Array(Math.min(this.#maximum, Math.max(extent, this.bytes.length * 2)));
    next.set(this.bytes.subarray(0, this.length));
    this.bytes = next;
  }

  byte(value: number): void {
    this.#reserve(1);
    this.bytes[this.length++] = value;
  }

  literal(input: Uint8Array): void {
    this.#reserve(input.length);
    this.bytes.set(input, this.length);
    this.length += input.length;
  }

  extend(length: number): void {
    while (length > 255) {
      this.byte(0);
      length -= 255;
    }
    this.byte(length);
  }

  finish(): Uint8Array<ArrayBuffer> {
    this.byte(17);
    this.byte(0);
    this.byte(0);
    return this.bytes.length === this.length ? this.bytes : this.bytes.slice(0, this.length);
  }
}

/** Emit one match, returning the byte whose low two bits can carry following literals. */
function writeMatch(output: Output, distance: number, length: number): number {
  if (distance <= 2048 && length <= 8) {
    const offset = distance - 1;
    const follow = output.length;
    output.byte(((length - 1) << 5) | ((offset & 7) << 2));
    output.byte(offset >> 3);
    return follow;
  }
  const far = distance > 16384;
  const offset = far ? distance - 16384 : distance - 1;
  const maximum = far ? 9 : 33;
  const family = far ? 16 | ((offset >> 11) & 8) : 32;
  output.byte(family | (length <= maximum ? length - 2 : 0));
  if (length > maximum) output.extend(length - maximum);
  const follow = output.length;
  output.byte((offset & 63) << 2);
  output.byte((offset & 0x3fff) >> 6);
  return follow;
}

/** Attach short literals to the previous match or emit a standalone literal run. */
function writeLiterals(output: Output, input: Uint8Array, follow: number): void {
  const length = input.length;
  if (length === 0) return;
  if (follow < 0 && length <= 238) output.byte(17 + length);
  else if (length <= 3) output.bytes[follow] = output.bytes[follow]! | length;
  else if (length <= 18) output.byte(length - 3);
  else {
    output.byte(0);
    output.extend(length - 18);
  }
  output.literal(input);
}

/**
 * Encode one owned legacy LZO1X block. One recent four-byte match per hash
 * bounds the search without a runtime codec or external dictionary.
 */
export function encodeLzo1x(
  source: Uint8Array,
  { maxOutputBytes = maximumSourceBytes, signal }: Lzo1xWriteOptionsType = {},
): Uint8Array<ArrayBuffer> {
  signal?.throwIfAborted();
  if (!isBytes(source)) throw new TypeError("LZO1X requires a native byte view.");
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) throw new RangeError("Invalid LZO1X output limit.");
  const bytes = toView(source);
  if (bytes.length > maximumSourceBytes) {
    throw new FormatError("budget-exceeded", "LZO1X plaintext exceeds the limit.");
  }
  if (maxOutputBytes < 3) throw new FormatError("budget-exceeded", "LZO1X encoded output exceeds the limit.");
  const input = toRequestBytes(bytes);
  const output = new Output(maxOutputBytes, input.length);
  const view = new DataView(input.buffer, input.byteOffset, input.length);
  const bits = Math.min(14, Math.max(2, 32 - Math.clz32(input.length)));
  // Store positions plus one so an unoccupied slot needs no initialization pass.
  const table = new Uint32Array(1 << bits);
  let literal = 0;
  let follow = -1;
  let at = 0;
  while (at + 4 <= input.length) {
    const word = view.getUint32(at, true);
    const index = Math.imul(word, 0x9e3779b1) >>> (32 - bits);
    const previous = table[index]! - 1;
    table[index] = at + 1;
    if (previous < 0 || at - previous > maximumDistance || view.getUint32(previous, true) !== word) {
      at++;
      continue;
    }
    signal?.throwIfAborted();
    let length = 4;
    while (
      at + length + 4 <= input.length &&
      view.getUint32(previous + length, true) === view.getUint32(at + length, true)
    ) length += 4;
    while (at + length < input.length && input[previous + length] === input[at + length]) length++;
    writeLiterals(output, input.subarray(literal, at), follow);
    follow = writeMatch(output, at - previous, length);
    at += length;
    literal = at;
  }
  signal?.throwIfAborted();
  writeLiterals(output, input.subarray(literal), follow);
  return output.finish();
}
