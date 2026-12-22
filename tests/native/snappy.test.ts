import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { snappyEquivalence } from "#tests/native/snappy.ts";

describe("Snappy Wasm chunk reads", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`reads verified Snappy chunks using ${delivery} ${variant}`, async () => {
        using native = await openWasm(delivery, variant);
        await snappyEquivalence(native);
      });
    }
  }
});
