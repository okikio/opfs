/** Exercise the installed raw and embedded shared Wasm through the positional Lzip API. */
import { deepStrictEqual } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { compileEmbeddedSharedWasm, compileSharedWasm, readSharedLzipBatch } from "@okikio/opfs/native/shared";
import { createByteSource } from "@okikio/opfs/source";
import { fromBase64 } from "../bytes.mjs";
import fixture from "../data/archive/lzip.json" with { type: "json" };
import { workers } from "./dedicated.mjs";

for (const variant of ["scalar", "simd"]) {
  for (const delivery of ["raw", "inline", "gzip"]) {
    it(`reads selected packed Lzip members through shared ${delivery} ${variant} Wasm`, async () => {
      const stem = variant === "simd" ? "opfs-simd" : "opfs";
      const module = delivery === "raw"
        ? await compileSharedWasm(
          await readFile(new URL(import.meta.resolve(`@okikio/opfs/native/shared/${stem}.wasm`))),
        )
        : await compileEmbeddedSharedWasm(variant, delivery);
      const threads = workers(new URL("./lzip.mjs", import.meta.url));
      try {
        const source = createByteSource(fromBase64(fixture.wire));
        const result = await readSharedLzipBatch(source, [1, 0, 1], { module, createWorker: threads.createWorker });
        const text = new TextDecoder();
        deepStrictEqual(result.map((bytes) => text.decode(bytes)), [
          "Second member with a distinct dictionary code.\n",
          "Lzip independent fixture\n",
          "Second member with a distinct dictionary code.\n",
        ]);
        threads.assertRetired();
      } finally {
        await threads.cleanup();
      }
    });
  }
}
