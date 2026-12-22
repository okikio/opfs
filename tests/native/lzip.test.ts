import { deepEqual, equal, throws } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { lzipEquivalence } from "#tests/native/lzip.ts";

for (const delivery of wasmDeliveries) {
  for (const variant of wasmVariants) {
    it(`verifies a buffered Lzip member through ${delivery} ${variant} Wasm`, async () => {
      using native = await openWasm(delivery, variant);
      await lzipEquivalence(native);
      const read = native.readLzipMember!;
      native[Symbol.dispose]();
      throws(() => read(new Uint8Array(), 0), TypeError);
    });
  }
}

it("leaves the exported Wasm destination untouched when Lzip verification fails", async () => {
  const raw = await readFile(new URL("../../src/native/opfs.wasm", import.meta.url));
  const archive = await readFile(new URL("../../crates/core/tests/fixtures/lzip/concatenated.lz", import.meta.url));
  const member = archive.subarray(60);
  const { instance } = await WebAssembly.instantiate(raw);
  const exports = instance.exports as {
    memory: WebAssembly.Memory;
    opfs_alloc: (size: number) => number;
    opfs_free: (at: number, size: number) => void;
    opfs_lzip_member: (from: number, size: number, to: number, length: number) => number;
  };
  const length = 47;
  const source = exports.opfs_alloc(member.length);
  const destination = exports.opfs_alloc(length);
  try {
    const input = new Uint8Array(exports.memory.buffer, source, member.length);
    input.set(member);
    input[61] = input[61]! ^ 1;
    const sentinel = new Uint8Array(length).fill(0xa5);
    new Uint8Array(exports.memory.buffer, destination, length).set(sentinel);
    equal(exports.opfs_lzip_member(source, member.length, destination, length), -12);
    deepEqual(new Uint8Array(exports.memory.buffer, destination, length), sentinel);
  } finally {
    exports.opfs_free(destination, length);
    exports.opfs_free(source, member.length);
  }
});
