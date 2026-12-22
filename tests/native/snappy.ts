/** Cross-runtime checks for the Snappy chunk adapter and its public range reader. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import { readSnappy } from "#src/archive/snappy.ts";
import type { Native } from "#src/native/types.ts";
import { createByteSource } from "#src/source.ts";

export async function snappyEquivalence(native: Native): Promise<void> {
  const read = native.readSnappyChunk?.bind(native);
  if (!read) throw new Error("Missing Snappy chunk binding.");
  const wire = new Uint8Array(
    await readFile(new URL("../../crates/core/tests/fixtures/snappy/libsnappy.sz", import.meta.url)),
  );
  const tracked: Native = {
    ...native,
    readSnappyChunk(kind, bytes, length) {
      widths.push([kind, length]);
      return read(kind, bytes, length);
    },
  };
  const widths: [0 | 1, number][] = [];
  const collect = async (bytes: Uint8Array, maxDecodedBytes?: number) => {
    const blocks: Uint8Array[] = [];
    for await (
      const block of readSnappy(createByteSource(bytes), {
        native: tracked,
        ...(maxDecodedBytes !== undefined ? { maxDecodedBytes } : {}),
      })
    ) blocks.push(block);
    return blocks;
  };
  const expected = [
    new TextEncoder().encode("opfs".repeat(16384)),
    new TextEncoder().encode("123456789"),
    new Uint8Array(),
  ];
  expect(await collect(wire)).toEqual(expected);
  expect(widths).toEqual([[0, 65536], [1, 9], [0, 0]]);
  widths.length = 0;
  await expect(collect(wire, 65535)).rejects.toMatchObject({ code: "budget-exceeded" });
  expect(widths).toEqual([]);
  expect(() => read(0, wire.subarray(14, 3098), 65535)).toThrow(RangeError);

  const corrupted = wire.slice();
  corrupted[3119] = corrupted[3119]! ^ 1;
  const partial = readSnappy(createByteSource(corrupted), { native: tracked });
  expect((await partial.next()).value).toEqual(expected[0]);
  await expect(partial.next()).rejects.toThrow("CRC32C");
}
