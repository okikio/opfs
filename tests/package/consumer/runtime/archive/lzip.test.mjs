/** Confirm the new buffered entry point is callable from a clean install. */
import { rejects } from "node:assert/strict";
import { it } from "node:test";
import { readLzipBuffered } from "@okikio/opfs/archive/lzip";
import { assertBytes, fromBase64 } from "../../bytes.mjs";
import fixture from "../../data/archive/lzip.json" with { type: "json" };

it("reads a selected buffered Lzip member from the installed archive leaf", async () => {
  const second = fromBase64(fixture.wire).subarray(60);
  const expected = new TextEncoder().encode("Second member with a distinct dictionary code.\n");
  assertBytes(await readLzipBuffered(second, { maxOutputBytes: 47 }), expected);
  await rejects(readLzipBuffered(second, { maxOutputBytes: 46 }), /output policy/u);
});
