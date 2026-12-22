import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { bzipStreamEquivalence, bzipStreamLifecycle } from "./bzip-stream.ts";

describe("whole-member BZip2 in Wasm", () => {
  for (const variant of wasmVariants) {
    for (const delivery of wasmDeliveries) {
      it(`decodes complete BZip2 members through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await bzipStreamEquivalence(native);
        await bzipStreamLifecycle(native);
      });
    }
  }
});
