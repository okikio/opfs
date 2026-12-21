import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { openXz } from "#src/archive/xz/mod.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createEmbeddedWasmNative } from "#src/native/embedded.ts";
import { createWasmNative } from "#src/native/wasm.ts";
import { createByteSource } from "#src/source.ts";
import { xzFixture } from "#harness/xz.ts";
import { selected, xzEquivalence } from "#tests/native/xz.ts";

describe("buffered XZ cross-runtime parity", () => {
  it("agrees with the portable TypeScript ByteSource reader", async () => {
    const archive = await openXz(createByteSource(await xzFixture()));
    expect((await archive.read({ offset: 4000, length: 4600 })).bytes).toEqual(selected());
  });

  for (const variant of ["scalar", "simd"] as const) {
    it(`reads the same verified range from raw and embedded ${variant} modules`, async () => {
      const asset = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
      const natives = [];
      try {
        natives.push(await createWasmNative(await readFile(new URL(`../../src/native/${asset}`, import.meta.url))));
        natives.push(await createEmbeddedWasmNative(variant));
        natives.push(await createRawEmbeddedWasmNative(variant));
        for (const native of natives) {
          expect(native.xzSimd).toBe(variant === "simd");
          await xzEquivalence(native.readXz);
        }
      } finally {
        for (const native of natives) native[Symbol.dispose]();
      }
    });
  }
});
