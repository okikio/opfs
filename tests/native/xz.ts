import { xzFixture } from "#harness/xz.ts";
import { expect } from "@std/expect";
import { FormatError } from "#src/format/error.ts";

/** Byte oracle for the indexed range crossing both block boundaries. */
export const selected = () =>
  Uint8Array.from({ length: 4600 }, (_, index) => {
    const at = 4000 + index;
    return (at * 71 + Math.floor(at / 256)) % 256;
  });

/** Checks all binding paths against the same independent byte and error oracle. */
export async function xzEquivalence(read: (bytes: Uint8Array, offset: number, length: number) => Uint8Array) {
  const input = await xzFixture();
  const expected = selected();
  expect(read(input, 4000, 4600)).toEqual(expected);
  expect(read(input, 4000, 96)).toEqual(expected.slice(0, 96));
  expect(read(input, 12288, 0)).toEqual(new Uint8Array());
  expect(() => read(input, 12288, 1)).toThrow(RangeError);
  expect(() => read(input, 0, 16 * 1024 * 1024 + 1)).toThrow(FormatError);
  expect(() => read(input.subarray(0, 18), 0, 1)).toThrow(FormatError);
}
