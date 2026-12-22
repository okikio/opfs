/** Run the buffered XAR contract against native Apple archives. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import type { XarIndex, XarRead } from "#src/native/xar.ts";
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
    const [name, stored] of [
      ["apple-gzip-sha256.xar", false],
      ["apple-stored-sha1.xar", true],
      ["apple-stored-sha512.xar", true],
    ] as const
  ) {
    const archive = await readFile(new URL(`../../crates/core/tests/fixtures/xar/${name}`, import.meta.url));
    const wrapped = new Uint8Array(archive.length + 2);
    wrapped.set(archive, 1);
    expect(read(wrapped.subarray(1, -1), "hello.txt", 9, 7)).toEqual({
      bytes: new TextEncoder().encode("XAR ora"),
      packedBytes: stored ? 20 : 28,
      decodedBytes: 20,
      archived: "verified",
      extracted: "verified",
    });
    const unchecked = read(archive, "hello.txt", 9, 7, { verify: false });
    expect(unchecked.archived).toBe("pending");
    expect(unchecked.packedBytes).toBe(stored ? 7 : 28);
    expect(read(archive, "empty", 0, 0).bytes).toHaveLength(0);
    expect(() => read(archive, "missing", 0, 1)).toThrow(RangeError);
    const damaged = Uint8Array.from(archive);
    const digest = 28 + Number(new DataView(damaged.buffer).getBigUint64(8));
    damaged[digest] = damaged[digest]! ^ 1;
    expect(() => read(damaged, "hello.txt", 9, 7, { verify: false })).toThrow("checksum did not match");
  }
}
