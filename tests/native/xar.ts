/** Run the buffered XAR contract against native Apple archives. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import type { XarBatchRead, XarIndex, XarRead } from "#src/native/xar.ts";
import { openXar } from "#src/archive/xar/mod.ts";
import { createByteSource } from "#src/source.ts";

/** Verify foreign index metadata against the portable index of the original Apple archive. */
export async function xarIndexEquivalence(indexXar: XarIndex): Promise<void> {
  const fixture = new URL("../../crates/core/tests/fixtures/xar/apple-gzip-sha256.xar", import.meta.url);
  const archive = await readFile(fixture);
  const portable = await openXar(createByteSource(archive), { subtle: globalThis.crypto.subtle });
  const indexed = indexXar(archive);
  expect(indexed.toc).toEqual(portable.toc);
  expect(indexed.entries).toMatchObject(portable.entries);
  const member = indexed.entries.find((entry) => entry.path === "hello.txt")!;
  expect(member.attributes[0]?.checksums?.archived?.algorithm).toBe("sha256");

  const damaged = Uint8Array.from(archive);
  const payload = indexed.heapOffset + member.data!.offset;
  damaged[payload] = damaged[payload]! ^ 1;
  expect(indexXar(damaged)).toEqual(indexed);
  damaged[indexed.heapOffset] = damaged[indexed.heapOffset]! ^ 1;
  expect(() => indexXar(damaged)).toThrow("checksum did not match");
}

/** Compare exact bytes, work counts, and integrity refusals. */
export async function xarEquivalence(read: XarRead): Promise<void> {
  for (
    const [name, stored, packed] of [
      ["apple-gzip-sha256.xar", false, 28],
      ["apple-bzip2-sha1.xar", false, 62],
      ["libarchive-lzma-sha1.xar", false, 44],
      ["libarchive-xz-sha1.xar", false, 76],
      ["apple-stored-sha1.xar", true, 20],
      ["apple-stored-sha512.xar", true, 20],
    ] as const
  ) {
    const archive = await readFile(new URL(`../../crates/core/tests/fixtures/xar/${name}`, import.meta.url));
    const wrapped = new Uint8Array(archive.length + 2);
    wrapped.set(archive, 1);
    expect(read(wrapped.subarray(1, -1), "hello.txt", 9, 7)).toEqual({
      bytes: new TextEncoder().encode("XAR ora"),
      packedBytes: packed,
      decodedBytes: 20,
      archived: "verified",
      extracted: "verified",
    });
    const unchecked = read(archive, "hello.txt", 9, 7, { verify: false });
    expect(unchecked.archived).toBe("pending");
    expect(unchecked.packedBytes).toBe(stored ? 7 : packed);
    expect(read(archive, "empty", 0, 0).bytes).toHaveLength(0);
    expect(() => read(archive, "missing", 0, 1)).toThrow(RangeError);
    const damaged = Uint8Array.from(archive);
    const digest = 28 + Number(new DataView(damaged.buffer).getBigUint64(8));
    damaged[digest] = damaged[digest]! ^ 1;
    expect(() => read(damaged, "hello.txt", 9, 7, { verify: false })).toThrow("checksum did not match");
  }
}

/** Compare ordered native batches with portable exact selections and checksum work. */
export async function xarBatchEquivalence(read: XarBatchRead, serial: XarRead): Promise<void> {
  const selections = [
    { path: "hello.txt", offset: 9, length: 7 },
    { path: "empty", offset: 0, length: 0 },
    { path: "nested/data.bin", offset: 254, length: 5 },
    { path: "hello.txt", offset: 9, length: 7 },
  ];
  for (
    const name of [
      "apple-gzip-sha256.xar",
      "apple-stored-sha512.xar",
      "apple-bzip2-sha1.xar",
      "libarchive-lzma-sha1.xar",
      "libarchive-xz-sha1.xar",
    ]
  ) {
    const original = await readFile(new URL(`../../crates/core/tests/fixtures/xar/${name}`, import.meta.url));
    const wrapped = new Uint8Array(original.length + 8);
    wrapped.set(original, 3);
    const archive = wrapped.subarray(3, 3 + original.length);
    const portable = await openXar(createByteSource(archive), { subtle: globalThis.crypto.subtle });
    for (const verify of [true, false]) {
      const actual = read(archive, selections, { workers: 4, verify });
      expect(actual).toHaveLength(selections.length);
      for (const [at, selection] of selections.entries()) {
        const entry = portable.entries.find(({ path }) => path === selection.path)!;
        const expected = await portable.read(entry.id, { offset: selection.offset, length: selection.length, verify });
        expect(actual[at]).toMatchObject({
          bytes: expected.bytes,
          archived: expected.archived,
          extracted: expected.extracted,
        });
        expect(actual[at]).toEqual(serial(archive, selection.path, selection.offset, selection.length, { verify }));
      }
      expect(actual[0]!.bytes.buffer).not.toBe(actual[3]!.bytes.buffer);
    }
    expect(() => read(archive, [], { workers: 4 })).toThrow(RangeError);
    expect(() => read(archive, selections, { workers: 5 })).toThrow(RangeError);
    const large = { path: "hello.txt", offset: 0, length: 9 * 1024 * 1024 };
    expect(() => read(archive, [large, large])).toThrow("output exceeds the buffered profile");
    expect(() => read(archive, [{ path: "missing", offset: 0, length: 0 }])).toThrow("not found");
    const member = portable.entries.find(({ path }) => path === "nested/data.bin")!;
    const damaged = archive.slice();
    const heap = 28 + Number(new DataView(damaged.buffer).getBigUint64(8));
    const at = heap + member.data!.offset;
    damaged[at] = damaged[at]! ^ 1;
    expect(() => read(damaged, selections, { workers: 4 })).toThrow("checksum did not match");
  }
}
