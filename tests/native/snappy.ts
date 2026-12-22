/** Cross-runtime checks for the Snappy chunk adapter and its public range reader. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import { readSnappy, writeSnappy } from "#src/archive/snappy.ts";
import type { Native } from "#src/native/types.ts";
import { createByteSource } from "#src/source.ts";
import { snappyWriteCases } from "../fixtures/snappy/cases.ts";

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

/** Compare complete native frame reads with independently generated chunk bytes in wire order. */
export async function snappyParallelEquivalence(native: Native): Promise<void> {
  const read = native.readSnappyParallel?.bind(native);
  if (!read) throw new Error("Missing native Snappy threaded reader.");
  const fixture = await readFile(new URL("../../crates/core/tests/fixtures/snappy/libsnappy.sz", import.meta.url));
  const wire = new Uint8Array(fixture.length * 3);
  for (let at = 0; at < wire.length; at += fixture.length) wire.set(fixture, at);
  const expected = new TextEncoder().encode(("opfs".repeat(16384) + "123456789").repeat(3));
  const options = { maxOutputBytes: expected.length, maxChunks: 18 };
  for (const workers of [1, 2, 3, 4]) expect(read(wire, { ...options, workers })).toEqual(expected);
  expect(read(wire.subarray(0, 10), { maxOutputBytes: 0, maxChunks: 1 })).toEqual(new Uint8Array());
  expect(() => read(wire, { ...options, workers: 5 })).toThrow(RangeError);
  expect(() => read(wire, { ...options, maxChunks: 17 })).toThrow("limit");
  expect(() => read(wire, { ...options, maxOutputBytes: expected.length - 1 })).toThrow("limit");
  wire[3119] = wire[3119]! ^ 1;
  expect(() => read(wire, { ...options, workers: 4 })).toThrow("CRC32C");
}

/** Compare the exact portable frame and verify which plaintext chunks the backend receives. */
export async function snappyWriteEquivalence(native: Native): Promise<void> {
  const write = native.writeSnappyChunk?.bind(native);
  if (!write) throw new Error("Missing Snappy packet writer.");
  const calls: number[] = [];
  const tracked: Pick<Native, "writeSnappyChunk"> = {
    writeSnappyChunk(strategy, bytes) {
      calls.push(bytes.length);
      return write(strategy, bytes);
    },
  };
  for (const { bytes, name } of snappyWriteCases()) {
    for (const strategy of ["fast", "stored"] as const) {
      const source = createByteSource(bytes);
      const expected = await Array.fromAsync(writeSnappy(source, { strategy }));
      const packets = await Array.fromAsync(writeSnappy(source, { strategy, native: tracked }));
      if (packets.length !== expected.length) throw new Error("Packet count differs: " + name);
      for (let index = 0; index < packets.length; index++) {
        expect(packets[index]).toEqual(expected[index]);
      }
      expect(calls.splice(0)).toEqual(
        Array.from(
          { length: Math.ceil(bytes.length / 65536) },
          (_, index) => Math.min(65536, bytes.length - index * 65536),
        ),
      );
    }
  }
  expect(() => write("fast", new Uint8Array())).toThrow(RangeError);
  expect(() => write("stored", new Uint8Array(65537))).toThrow(RangeError);
  const padded = new TextEncoder().encode("_123456789_");
  const stored = write("stored", padded.subarray(1, -1));
  padded.fill(0);
  expect(stored).toEqual(Uint8Array.of(1, 13, 0, 0, 229, 176, 138, 199, ...new TextEncoder().encode("123456789")));
}

/** Buffered native lanes must emit the same frames even with uneven input and a tight wire cap. */
export async function snappyParallelWriteEquivalence(native: Native): Promise<void> {
  const write = native.writeSnappyParallel?.bind(native);
  if (!write) throw new Error("Missing threaded Snappy writer.");
  const cases = snappyWriteCases();
  const mixed = cases.find(({ name }) => name === "mixed")!.bytes;
  const padded = new Uint8Array(2 * mixed.length + 17);
  padded.set(mixed, 8);
  padded.set(mixed, 8 + mixed.length);
  const source = padded.subarray(8, -9);
  for (const bytes of [cases[0]!.bytes, source]) {
    for (const strategy of ["fast", "stored"] as const) {
      const packets = await Array.fromAsync(writeSnappy(createByteSource(bytes), { strategy }));
      const expected = new Uint8Array(await new Blob(packets).arrayBuffer());
      const options = { strategy, maxChunks: packets.length, maxOutputBytes: expected.length };
      for (const workers of [1, 2, 3, 4]) expect(write(bytes, { ...options, workers })).toEqual(expected);
      expect(() => write(bytes, { ...options, maxOutputBytes: expected.length - 1 })).toThrow(RangeError);
      expect(() => write(bytes, { ...options, maxChunks: packets.length - 1 })).toThrow();
    }
  }
  expect(() => write(source, { workers: 0 })).toThrow(RangeError);
  expect(() => write(source, { workers: 5 })).toThrow(RangeError);
}
