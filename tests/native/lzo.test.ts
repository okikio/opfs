import { throws } from "node:assert/strict";
import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import { expectBytes } from "#tests/harness/bytes.ts";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { encodeLzo1x } from "#src/codec/lzo/mod.ts";
import { lzoCases } from "#tests/fixtures/lzo/cases.ts";
import fixtures from "#tests/fixtures/lzo/liblzo2.json" with { type: "json" };

const cases = lzoCases();

for (const delivery of wasmDeliveries) {
  for (const variant of wasmVariants) {
    it(`reads and writes independent LZO1X fixtures through ${delivery} ${variant} Wasm`, async () => {
      using native = await openWasm(delivery, variant);
      const read = native.readLzoBlock!;
      const write = native.writeLzoBlock!;
      const retained = new Map<Uint8Array, Uint8Array>();
      for (const name of Object.keys(fixtures) as (keyof typeof fixtures)[]) {
        const input = new Uint8Array(cases[name].input);
        const reference = decodeBase64(fixtures[name]);
        const expected = encodeLzo1x(input);
        const sample = new Uint8Array(input.length + 2);
        sample.set(input, 1);
        const written = write(sample.subarray(1, -1), expected.length);
        expectBytes(written, expected, "native LZO result");
        expectBytes(read(reference, input.length), input, "native LZO result");
        expectBytes(read(written, input.length), input, "native LZO result");
        retained.set(written, expected);
        throws(() => write(input, expected.length - 1), { code: "budget-exceeded" });
      }
      const zeroRun = Uint8Array.of(17, 1, 18, 42, 31, 255, 255, 2, 9, 8, 7, 17, 0, 0);
      const plain = new Uint8Array(31);
      plain[0] = 42;
      plain.set([9, 8, 7], 28);
      expectBytes(read(zeroRun, plain.length), plain, "native LZO result");
      throws(() => read(Uint8Array.of(17, 2, 17, 0, 0), 0), { code: "unsupported-profile" });
      throws(() => read(Uint8Array.of(17, 0), 0), { code: "invalid-archive" });
      throws(() => read(Uint8Array.of(17, 0, 0), 1), { code: "invalid-archive" });
      throws(() => read(Uint8Array.of(), 1.5), RangeError);
      native[Symbol.dispose]();
      throws(() => read(Uint8Array.of(), 0), TypeError);
      for (const [written, expected] of retained) expectBytes(written, expected, "native LZO result");
    });
  }
}

it("keeps raw Wasm destinations untouched on error and preserves the writer's unused suffix", async () => {
  const raw = await readFile(new URL("../../src/native/opfs.wasm", import.meta.url));
  const { instance } = await WebAssembly.instantiate(raw);
  const exports = instance.exports as {
    memory: WebAssembly.Memory;
    opfs_alloc: (length: number) => number;
    opfs_free: (pointer: number, length: number) => void;
    opfs_lzo1x_read: (input: number, size: number, output: number, length: number) => number;
    opfs_lzo1x_write: (input: number, size: number, output: number, capacity: number) => number;
  };
  const packed = decodeBase64(fixtures.tiny);
  const plain = cases.tiny.input;
  const source = exports.opfs_alloc(packed.length);
  const capacity = 32;
  const destination = exports.opfs_alloc(capacity);
  try {
    const sentinel = new Uint8Array(capacity).fill(165);
    const target = () => new Uint8Array(exports.memory.buffer, destination, capacity);
    const input = () => new Uint8Array(exports.memory.buffer, source, packed.length);
    input().set(packed);
    target().set(sentinel);
    expect(exports.opfs_lzo1x_read(source, packed.length - 1, destination, plain.length)).toBe(-11);
    expect(exports.opfs_lzo1x_read(source, packed.length, destination, plain.length + 1)).toBe(-2);
    expect(exports.opfs_lzo1x_read(source, packed.length, destination, plain.length - 1)).toBe(-10);
    expect(exports.opfs_lzo1x_read(source, packed.length, 0, plain.length)).toBe(-2);
    expectBytes(target(), sentinel, "native LZO result");
    expect(exports.opfs_lzo1x_read(source, packed.length, destination, plain.length)).toBe(0);
    expectBytes(target().subarray(0, plain.length), plain, "native LZO result");
    input().set(plain);
    target().set(sentinel);
    expect(exports.opfs_lzo1x_write(source, plain.length, destination, packed.length - 1)).toBe(-10);
    expectBytes(target(), sentinel, "native LZO result");
    const written = exports.opfs_lzo1x_write(source, plain.length, destination, capacity);
    expect(written).toBe(packed.length);
    expectBytes(target().subarray(0, written), packed, "native LZO result");
    expectBytes(target().subarray(written), sentinel.subarray(written), "native LZO result");
    expect(exports.opfs_lzo1x_write(0, 0, destination, 3)).toBe(3);
    expect(exports.opfs_lzo1x_read(destination, 3, 0, 0)).toBe(0);
  } finally {
    exports.opfs_free(destination, capacity);
    exports.opfs_free(source, packed.length);
  }
});
