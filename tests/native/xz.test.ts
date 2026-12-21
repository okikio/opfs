import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { openXz } from "../../src/archive/xz/mod.ts";
import { createEmbeddedWasmNative } from "../../src/native/embedded.ts";
import { createWasmNative } from "../../src/native/wasm.ts";
import { createByteSource } from "../../src/source.ts";
import { fixture, selected, xzEquivalence } from "./xz.ts";

describe("buffered XZ cross-runtime parity", () => {
  it("agrees with the portable TypeScript ByteSource reader", async () => {
    const archive = await openXz(createByteSource(await fixture()));
    expect((await archive.read({ offset: 4000, length: 4600 })).bytes).toEqual(selected());
  });

  for (const variant of ["scalar", "simd"] as const) {
    it(`reads the same verified range from raw and embedded ${variant} modules`, async () => {
      const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
      using raw = await createWasmNative(await readFile(new URL(`../../src/native/${asset}`, import.meta.url)));
      using compressed = await createEmbeddedWasmNative(variant);
      expect(raw.xzSimd).toBe(variant === "simd");
      expect(compressed.xzSimd).toBe(raw.xzSimd);
      await xzEquivalence(raw.readXz);
      await xzEquivalence(compressed.readXz);
    });
  }
});
