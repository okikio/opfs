import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { binHexEquivalence } from "#tests/native/binhex.ts";

describe("BinHex Wasm fork reads", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`reads verified forks using ${delivery} ${variant} packaging`, async () => {
        using native = await openWasm(delivery, variant);
        await binHexEquivalence(native.readBinHex);
      });
    }
  }
});
