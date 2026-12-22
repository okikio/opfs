/** Run the buffered XAR contract against native Apple archives. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import type { XarBatchRead, XarBatchReadAt, XarIndex, XarIndexAt, XarRead, XarReadAt } from "#src/native/xar.ts";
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

/** Verify the foreign positional reader against buffered and sparse snapshots. */
export async function xarAtEquivalence(index: XarIndexAt, read: XarReadAt, buffered: XarRead): Promise<void> {
  const fixtures = new URL("../../crates/core/tests/fixtures/xar/", import.meta.url);
  const archive = await readFile(new URL("libarchive-xz-sha1.xar", fixtures));
  const resident = {
    size: archive.length,
    read: (offset: number, length: number) => archive.subarray(offset, offset + length),
  };
  expect(read(resident, "hello.txt", 9, 7)).toEqual(buffered(archive, "hello.txt", 9, 7));

  const prefix = await readFile(new URL("sparse-prefix.xar", fixtures));
  const member = prefix.length + 2 ** 32 + 123;
  const width = 65536 + 17;
  const calls: [number, number][] = [];
  const snapshot = {
    size: member + width,
    read(offset: number, length: number) {
      calls.push([offset, length]);
      expect(length).toBeGreaterThan(0);
      expect(length).toBeLessThanOrEqual(65536);
      if (offset < prefix.length) return prefix.subarray(offset, offset + length);
      expect(offset).toBeGreaterThanOrEqual(member);
      expect(offset + length).toBeLessThanOrEqual(this.size);
      return new Uint8Array(length).fill(65);
    },
  };
  const metadata = [[0, 28], [28, prefix.length - 28]];
  expect(index(snapshot)).toMatchObject({
    heapOffset: prefix.length,
    entries: [{ path: "sparse", data: { offset: 2 ** 32 + 123, size: width } }],
  });
  expect(calls.slice(0, 2)).toEqual(metadata);
  expect(calls.length === 2 || calls.length === 4).toBe(true);
  if (calls.length === 4) expect(calls.slice(2)).toEqual(metadata);

  calls.length = 0;
  expect(read(snapshot, "sparse", 8, 4, { verify: false })).toMatchObject({
    bytes: Uint8Array.of(65, 65, 65, 65),
    packedBytes: 4,
    decodedBytes: 4,
  });
  expect(calls).toEqual([...metadata, [member + 8, 4]]);

  calls.length = 0;
  expect(() => read(snapshot, "sparse", -1, 4)).toThrow(RangeError);
  expect(calls).toEqual([]);
  expect(() => index({ ...snapshot, read: () => new Uint8Array() })).toThrow("short or oversized span");
  const failure = { response: "source disappeared" };
  let caught: unknown;
  calls.length = 0;
  try {
    read(
      {
        ...snapshot,
        read(offset, length) {
          const bytes = snapshot.read(offset, length);
          if (offset === member + 65536) throw failure;
          return bytes;
        },
      },
      "sparse",
      0,
      width,
      { verify: false },
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(failure);
  expect(calls).toEqual([...metadata, [member, 65536], [member + 65536, 17]]);
  expect(read(snapshot, "sparse", 8, 1, { verify: false }).bytes).toEqual(Uint8Array.of(65));
}

/** Compare real archives and exercise caller-thread batching over a sparse source. */
export async function xarBatchAtEquivalence(batch: XarBatchReadAt, buffered: XarBatchRead): Promise<void> {
  const fixtures = new URL("../../crates/core/tests/fixtures/xar/", import.meta.url);
  const preview = { path: "hello.txt", offset: 9, length: 7 };
  const selections = [preview, { path: "empty", offset: 0, length: 0 }, preview];
  for (const name of ["apple-stored-sha1.xar", "apple-bzip2-sha1.xar", "libarchive-xz-sha1.xar"]) {
    const archive = await readFile(new URL(name, fixtures));
    const source = {
      size: archive.length,
      read: (offset: number, length: number) => archive.subarray(offset, offset + length),
    };
    const actual = batch(source, selections);
    expect(actual).toEqual(buffered(archive, selections));
    expect(actual[0]!.bytes.buffer).not.toBe(actual[2]!.bytes.buffer);
  }

  const prefix = await readFile(new URL("sparse-prefix.xar", fixtures));
  const member = prefix.length + 2 ** 32 + 123;
  const failure = { error: "source disconnected" };
  const calls: [number, number][] = [];
  const source = {
    size: member + 65553,
    read(offset: number, length: number) {
      calls.push([offset, length]);
      if (offset < prefix.length) return prefix.subarray(offset, offset + length);
      if (offset === member + 65536) throw failure;
      expect(offset).toBeGreaterThanOrEqual(member);
      return new Uint8Array(length).fill(offset === member + 8 ? 65 : 66);
    },
  };
  const metadata = [[0, 28], [28, prefix.length - 28]];
  const first = { path: "sparse", offset: 8, length: 4 };
  const second = { path: "sparse", offset: 4, length: 1 };
  const full = { path: "sparse", offset: 0, length: 65553 };
  const options = { verify: false };
  expect(() => batch(source, [first, { ...second, offset: 65553 }], options)).toThrow();
  expect(calls).toEqual(metadata);
  calls.length = 0;
  expect(batch(source, [first, second], options).map(({ bytes }) => bytes)).toEqual([
    Uint8Array.of(65, 65, 65, 65),
    Uint8Array.of(66),
  ]);
  expect(calls).toEqual([...metadata, [member + 8, 4], [member + 4, 1]]);

  calls.length = 0;
  let caught: unknown;
  try {
    batch(source, [first, full, second], options);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBe(failure);
  expect(calls).toEqual([...metadata, [member + 8, 4], [member, 65536], [member + 65536, 17]]);
  expect(batch(source, [second], options)[0]!.bytes).toEqual(Uint8Array.of(66));
}

/** Compare exact Apple attribute bytes and mixed batch order through foreign bindings. */
export async function xarAttributeEquivalence(
  buffered: XarRead,
  batch: (
    archive: Uint8Array,
    items: Parameters<XarBatchRead>[1],
  ) => ReturnType<XarBatchRead> | Promise<ReturnType<XarBatchRead>>,
  positional?: XarReadAt,
): Promise<void> {
  const archive = await readFile(
    new URL("../../crates/core/tests/fixtures/xar/apple-zlib-attribute.xar", import.meta.url),
  );
  const attribute = "com.okikio.fixture";
  const preview = { path: "member", offset: 3, length: 5, attribute };
  const body = { path: "member", offset: 0, length: 5 };
  const expected = {
    bytes: new TextEncoder().encode("OPFS-"),
    archived: "verified",
    extracted: "verified",
    packedBytes: 20,
    decodedBytes: 12,
  };
  expect(buffered(archive, preview.path, preview.offset, preview.length, { attribute })).toEqual(expected);
  const selections = await batch(archive, [preview, body, preview]);
  expect(selections[0]).toEqual(expected);
  expect(selections[1]!.bytes).toEqual(new TextEncoder().encode("the f"));
  expect(selections[2]).toEqual(expected);
  expect(selections[0]!.bytes.buffer).not.toBe(selections[2]!.bytes.buffer);
  expect(() => buffered(archive, preview.path, 0, 0, { attribute: "missing" })).toThrow("not found");
  if (positional) {
    expect(positional(
      {
        size: archive.length,
        read: (offset, length) => archive.subarray(offset, offset + length),
      },
      preview.path,
      preview.offset,
      preview.length,
      { attribute },
    )).toEqual(expected);
  }
}

/** Verify foreign metadata and payload reads for either hardlink declaration order. */
export async function xarHardlinkEquivalence(
  index: XarIndex,
  read: XarRead,
  batch: (
    archive: Uint8Array,
    items: Parameters<XarBatchRead>[1],
  ) => ReturnType<XarBatchRead> | Promise<ReturnType<XarBatchRead>>,
  positional?: XarReadAt,
): Promise<void> {
  const folder = new URL("../../crates/core/tests/fixtures/xar/", import.meta.url);
  for (const name of ["apple-hardlink.xar", "libarchive-hardlink.xar", "apple-empty-hardlink.xar"]) {
    const bytes = await readFile(new URL(name, folder));
    const portable = await openXar(createByteSource(bytes), { subtle: globalThis.crypto.subtle });
    const entries = index(bytes).entries;
    expect(entries).toMatchObject(portable.entries);
    const size = name === "apple-empty-hardlink.xar" ? 0 : 34;
    const expected = new TextEncoder().encode(size === 0 ? "" : "The hardlink body is stored once.\n");
    const alias = read(bytes, "alias", 0, size);
    expect(alias.bytes).toEqual(expected);
    if (size) expect(alias).toMatchObject({ archived: "verified", extracted: "verified" });
    const receipts = await batch(bytes, [
      { path: "alias", offset: 0, length: size },
      { path: "original", offset: 0, length: size },
    ]);
    expect(receipts).toEqual([alias, alias]);
    if (positional) {
      const source = {
        size: bytes.length,
        read: (offset: number, length: number) => bytes.subarray(offset, offset + length),
      };
      expect(positional(source, "alias", 0, size)).toEqual(alias);
    }
  }
}
