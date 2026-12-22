import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import {
  lz4DictionaryWriteEquivalence,
  lz4LegacyFrameEquivalence,
  lz4LegacyReadEquivalence,
  lz4LinkedWriteEquivalence,
  lz4WriteEquivalence,
} from "./lz4-write.ts";

describe("native LZ4 writers in private Wasm", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`matches exact TypeScript writer bytes through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await lz4WriteEquivalence(native);
      });
      it(`writes dictionary frames through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await lz4DictionaryWriteEquivalence(native);
      });
      it(`writes linked frames through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await lz4LinkedWriteEquivalence(native);
      });
      it(`uses native legacy LZ4 whole-frame sessions through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await lz4LegacyFrameEquivalence(native);
      });

      it(`reads legacy LZ4 frames through ${delivery} ${variant} Wasm block kernels`, async () => {
        using native = await openWasm(delivery, variant);
        await lz4LegacyReadEquivalence(native);
      });
    }
  }
});
