import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import {
  deflateEquivalence,
  deflateWriteEquivalence,
  fixedDeflateEquivalence,
  streamingDeflateEquivalence,
  streamingDeflateWriteEquivalence,
  zlibDictionaryEquivalence,
  zlibDictionaryWriteEquivalence,
} from "#tests/native/deflate.ts";

describe("DEFLATE Wasm readers and writers", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`decodes and writes exact streams using ${delivery} ${variant} packaging`, async () => {
        using native = await openWasm(delivery, variant);
        await deflateEquivalence(native.readDeflate);
        await deflateWriteEquivalence(native.writeDeflate);
        await streamingDeflateWriteEquivalence(native);
        await fixedDeflateEquivalence(native);
        await streamingDeflateEquivalence(native);
        await zlibDictionaryEquivalence(native);
        await zlibDictionaryWriteEquivalence(native);
      });
    }
  }
});
