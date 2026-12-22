/** Private Snappy block grammar shared by framing and Parquet. @module */
import { invalid } from "../format/error.ts";

/** Decode a complete stream block after admitting its declared size. */
export function unpackSnappy(
  input: Uint8Array,
  maximum: number,
  admit: (size: number) => void,
): Uint8Array<ArrayBuffer> {
  const { size, end } = snappyPreamble(input, maximum);
  admit(size);
  return decodeSnappyTags(input.subarray(end), size);
}

/** Decode tags after the caller has admitted the declared output extent. */
export function decodeSnappyTags(input: Uint8Array, size: number): Uint8Array<ArrayBuffer> {
  let at = 0;
  const read = (width: number): number => {
    if (width > input.length - at) throw invalid("Truncated Snappy element.");
    let value = 0;
    for (let i = 0; i < width; i++) value += input[at++]! * 256 ** i;
    return value;
  };
  const output = new Uint8Array(size);
  let written = 0;
  while (at < input.length) {
    const tag = read(1), kind = tag & 3, upper = tag >>> 2;
    if (kind === 0) {
      const length = (upper < 60 ? upper : read(upper - 59)) + 1;
      if (length > input.length - at || length > size - written) throw invalid("Invalid Snappy literal extent.");
      output.set(input.subarray(at, at + length), written);
      at += length;
      written += length;
      continue;
    }
    const length = kind === 1 ? ((tag >>> 2) & 7) + 4 : upper + 1;
    const distance = kind === 1 ? (tag & 224) * 8 + read(1) : read(kind === 2 ? 2 : 4);
    if (distance === 0 || distance > written || length > size - written) throw invalid("Invalid Snappy backreference.");
    // Copy forward because repeated patterns can overlap the destination.
    for (let i = 0; i < length; i++, written++) output[written] = output[written - distance]!;
  }
  if (written !== size) throw invalid("Snappy block ended before its declared size.");
  return output;
}

/** Admit a raw decoded extent before a portable allocation or foreign call. */
export function snappyPreamble(input: Uint8Array, maximum: number): { size: number; end: number } {
  let size = 0;
  for (let at = 0; at < 5; at++) {
    const byte = input[at];
    if (byte === undefined) throw invalid("Truncated Snappy element.");
    size += (byte & 127) * 128 ** at;
    if (size > maximum || size > 0xffff_ffff) throw invalid("Snappy block exceeds the admitted decoded extent.");
    if (byte < 128) return { size, end: at + 1 };
  }
  throw invalid("Snappy size preamble exceeds five bytes.");
}
