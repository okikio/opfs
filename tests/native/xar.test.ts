import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { xarEquivalence, xarIndexEquivalence } from "#tests/native/xar.ts";

describe("XAR Wasm reads", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`reads verified members using ${delivery} ${variant} packaging`, async () => {
        using native = await openWasm(delivery, variant);
        await xarIndexEquivalence(native.indexXar);
        await xarEquivalence(native.readXar);
      });
    }
  }
});
