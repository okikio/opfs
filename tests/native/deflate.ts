/** Common checks for the same exact DEFLATE operation through each foreign host. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import type { DeflateRead } from "#src/native/deflate.ts";

const root = new URL("../../crates/core/tests/fixtures/deflate/", import.meta.url);

export async function deflateEquivalence(read: DeflateRead): Promise<void> {
  for (
    const [name, format, length] of [
      ["stored.raw", "deflate-raw", 1001],
      ["fixed.raw", "deflate-raw", 70113],
      ["dynamic.raw", "deflate-raw", 135001],
      ["dynamic.zlib", "deflate", 135001],
      ["dynamic.gzip", "gzip", 135001],
    ] as const
  ) {
    const input = new Uint8Array(await readFile(new URL(name, root)));
    const expected = Uint8Array.from({ length }, (_, index) => ((index % 7001) * 23) % 251);
    expect(read(input, format, length)).toEqual(expected);
    expect(() => read(input, format, length - 1)).toThrow();
    expect(() => read(input.subarray(0, -1), format, length)).toThrow();
    if (format !== "deflate-raw") {
      input[input.length - 1] = input[input.length - 1]! ^ 1;
      expect(() => read(input, format, length)).toThrow("checksum");
    }
  }
  expect(() => read(new Uint8Array(), "gzip", 16 * 1024 * 1024 + 1)).toThrow("buffered profile");
  expect(read(Uint8Array.of(3, 0), "deflate-raw", 0)).toEqual(new Uint8Array());
}
