import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { lz4FrameAdmission, lz4FrameEquivalence } from "./lz4-frame.ts";

describe("native LZ4 frames in private Wasm", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`verifies independent full frames through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await lz4FrameEquivalence(native);
        await lz4FrameAdmission(native);
      });
    }
  }
});
