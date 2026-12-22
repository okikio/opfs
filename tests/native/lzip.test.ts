import { deepEqual, equal, throws } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { readLzipBuffered } from "#src/archive/lzip/mod.ts";
import { randomBytes } from "#tests/fixtures/codec.ts";
import { lzipEquivalence, lzipWriteEquivalence } from "#tests/native/lzip.ts";

for (const delivery of wasmDeliveries) {
  for (const variant of wasmVariants) {
    it(`verifies a buffered Lzip member through ${delivery} ${variant} Wasm`, async () => {
      using native = await openWasm(delivery, variant);
      await lzipEquivalence(native);
      const read = native.readLzipMember!;
      native[Symbol.dispose]();
      throws(() => read(new Uint8Array(), 0), TypeError);
    });

    it(`writes a complete Lzip member through ${delivery} ${variant} Wasm`, async () => {
      using native = await openWasm(delivery, variant);
      await lzipWriteEquivalence(native);
      const write = native.writeLzipMember!;
      native[Symbol.dispose]();
      throws(() => write(new Uint8Array(), 36), TypeError);
    });
  }
}

it("keeps completed Lzip output after larger Wasm allocations and disposal", async () => {
  using native = await openWasm("file", "simd");
  const binary = Uint8Array.of(0, 128, 255);
  const first = native.writeLzipMember!(binary, 39);
  const large = Uint8Array.from(randomBytes(1 << 17, 1091));
  const next = native.writeLzipMember!(large, 1 << 20);
  native[Symbol.dispose]();
  deepEqual(await readLzipBuffered(first), binary);
  deepEqual(await readLzipBuffered(next), large);
});

it("preserves the exported Wasm destination when Lzip verification or writing fails", async () => {
  const raw = await readFile(new URL("../../src/native/opfs.wasm", import.meta.url));
  const archive = await readFile(new URL("../../crates/core/tests/fixtures/lzip/concatenated.lz", import.meta.url));
  const member = archive.subarray(60);
  const { instance } = await WebAssembly.instantiate(raw);
  const exports = instance.exports as {
    memory: WebAssembly.Memory;
    opfs_alloc: (size: number) => number;
    opfs_free: (at: number, size: number) => void;
    opfs_lzip_member: (from: number, size: number, to: number, length: number) => number;
    opfs_lzip_write_member: (from: number, size: number, to: number, capacity: number) => number;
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
    input.set(Uint8Array.of(0, 128, 255));
    const expected = Uint8Array.from(
      (await readFile(new URL("../../crates/core/tests/fixtures/lzip/writer.lz", import.meta.url))).subarray(0, 39),
    );
    equal(exports.opfs_lzip_write_member(source, 3, destination, 38), -10);
    deepEqual(new Uint8Array(exports.memory.buffer, destination, length), sentinel);
    equal(exports.opfs_lzip_write_member(source, 3, destination, length), expected.length);
    deepEqual(new Uint8Array(exports.memory.buffer, destination, expected.length), expected);
    deepEqual(
      new Uint8Array(exports.memory.buffer, destination + expected.length, length - expected.length),
      sentinel.subarray(expected.length),
    );
  } finally {
    exports.opfs_free(destination, length);
    exports.opfs_free(source, member.length);
  }
});
