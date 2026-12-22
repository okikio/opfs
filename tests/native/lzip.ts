/** The independent member oracle and native adapter contract. @module */
import { deepEqual, rejects, throws } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readLzipBuffered } from "#src/archive/lzip.ts";
import type { Native } from "#src/native/types.ts";

export async function lzipEquivalence(native: Native): Promise<void> {
  const { readLzipMember } = native;
  if (!readLzipMember) throw new TypeError("Native Lzip member decoder is missing.");
  const base = new URL("../../crates/core/tests/fixtures/lzip/", import.meta.url);
  const archive = Uint8Array.from(await readFile(new URL("concatenated.lz", base)));
  const empty = Uint8Array.from(await readFile(new URL("empty.lz", base)));
  const second = archive.subarray(60);
  const expected = new TextEncoder().encode("Second member with a distinct dictionary code.\n");
  deepEqual(await readLzipBuffered(second, { native }), expected);
  deepEqual(await readLzipBuffered(second), expected);
  deepEqual(await readLzipBuffered(empty, { native }), new Uint8Array());
  await rejects(readLzipBuffered(second, { native, maxOutputBytes: 46 }), /output policy/u);
  await rejects(readLzipBuffered(archive, { native }), /member extent/u);
  const corrupt = second.slice();
  corrupt[61] = corrupt[61]! ^ 1;
  await rejects(readLzipBuffered(corrupt, { native }), /CRC32/u);
  throws(() => readLzipMember(second, 46), /decoded size/u);
}
