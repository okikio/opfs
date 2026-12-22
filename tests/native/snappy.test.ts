import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { snappyEquivalence, snappyWriteEquivalence } from "#tests/native/snappy.ts";

describe("Snappy Wasm packets", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`reads verified Snappy chunks using ${delivery} ${variant}`, async () => {
        using native = await openWasm(delivery, variant);
        await snappyEquivalence(native);
      });
      it(`writes bounded Snappy packets using ${delivery} ${variant}`, async () => {
        using native = await openWasm(delivery, variant);
        await snappyWriteEquivalence(native);
      });
    }
  }
});

describe("Raw Snappy writer ABI", () => {
  for (const variant of wasmVariants) {
    it(`leaves a short ${variant} Wasm destination unchanged`, async () => {
      const file = variant === "simd" ? "opfs-simd.wasm" : "opfs.wasm";
      const bytes = await readFile(new URL(`../../src/native/${file}`, import.meta.url));
      const { instance } = await WebAssembly.instantiate(bytes);
      const abi = instance.exports as {
        memory: WebAssembly.Memory;
        opfs_alloc(length: number): number;
        opfs_free(pointer: number, length: number): void;
        opfs_snappy_write_chunk(
          strategy: number,
          source: number,
          size: number,
          output: number,
          capacity: number,
        ): number;
      };
      const expected = Uint8Array.of(1, 13, 0, 0, 229, 176, 138, 199, ...new TextEncoder().encode("123456789"));
      const source = abi.opfs_alloc(9);
      const output = abi.opfs_alloc(18);
      try {
        new Uint8Array(abi.memory.buffer, source, 9).set(expected.subarray(8));
        new Uint8Array(abi.memory.buffer, output, 18).fill(0xa5);
        expect(abi.opfs_snappy_write_chunk(1, source, 9, output, 16)).toBe(-2);
        expect(new Uint8Array(abi.memory.buffer, output, 18)).toEqual(new Uint8Array(18).fill(0xa5));
        expect(abi.opfs_snappy_write_chunk(1, source, 9, output, 18)).toBe(17);
        const written = new Uint8Array(abi.memory.buffer, output, 18);
        expect(written.subarray(0, 17)).toEqual(expected);
        expect(written[17]).toBe(0xa5);
      } finally {
        abi.opfs_free(source, 9);
        abi.opfs_free(output, 18);
      }
    });
  }
});
