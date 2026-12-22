/** Run the buffered XAR contract against native Apple archives. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import type { XarRead } from "#src/native/xar.ts";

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
