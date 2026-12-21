import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { deflateEquivalence, streamingDeflateEquivalence } from "#tests/native/deflate.ts";

describe("Buffered DEFLATE Wasm reads", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`decodes exact streams using ${delivery} ${variant} packaging`, async () => {
        using native = await openWasm(delivery, variant);
        await deflateEquivalence(native.readDeflate);
        await streamingDeflateEquivalence(native);
      });
    }
  }
});
