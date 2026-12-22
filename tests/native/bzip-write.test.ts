import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { createBzipEncoder } from "#src/codec/bzip/write.ts";
import { createByteSource } from "#src/source.ts";
import { bzipWriteEquivalence } from "./bzip-write.ts";

describe("whole-member BZip2 writing in private Wasm", () => {
  for (const variant of wasmVariants) {
    for (const delivery of wasmDeliveries) {
      it(`writes exact BZip2 members through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await bzipWriteEquivalence(native);
      });
    }
  }

  it("reuses a Wasm preparation slot after a refused grant", async () => {
    using native = await openWasm("file", "scalar");
    using slot = native.createBzipBlockWriter!(32);
    const input = new Uint8Array([2, 1, 2, 1, 2, 1]);
    expect(() => slot.prepare(input, 1)).toThrow("step limit");
    const first = slot.prepare(input, 1000);
    const next = slot.prepare(Uint8Array.of(3), 1000);
    expect(first.block.alphabet).toEqual(Uint8Array.of(1, 2));
    expect(next.block.alphabet).toEqual(Uint8Array.of(3));
    expect(first.block.symbols[first.block.symbols.length - 1]).toBe(3);
    expect(slot.prepare(input, first.steps)).toEqual(first);
    slot[Symbol.dispose]();
    expect(() => slot.prepare(input, 1000)).toThrow("closed");
  });

  it("refuses an insufficient Wasm grant and retires active writers on disposal", async () => {
    using native = await openWasm("file", "scalar");
    const emptySource = createByteSource(new Uint8Array());
    expect(() =>
      createBzipEncoder(emptySource, {
        encoderBackend: "native",
        native,
        outputChunkBytes: 8,
        maxMemoryBytes: 16,
      })
    ).toThrow("scratch exceeds memory policy");
    const source = createByteSource(new Uint8Array(200));
    const encoder = createBzipEncoder(source, { encoderBackend: "native", native, maxOutputBytes: 1 });
    await expect(encoder.stream.getReader().read()).rejects.toMatchObject({ code: "budget-exceeded" });
    await expect(encoder.finished).rejects.toMatchObject({ code: "budget-exceeded" });

    const limits = {
      maxSourceBytes: 0,
      maxDecodedBytes: 0,
      maxOutputBytes: 14,
      maxBlocks: 0,
      maxMemoryBytes: 65536,
      maxSteps: 1000,
      outputChunkBytes: 8,
    };
    using writer = native.createBzipWriter!(limits);
    const empty = new Uint8Array();
    expect(() => writer.step(empty, 9, true)).toThrow("admitted span");
    const prefix = writer.step(empty, 8, true);
    expect(prefix).toMatchObject({ status: "output", outputBytes: 8 });
    expect(writer.step(empty, 8, true)).toMatchObject({ status: "done", outputBytes: 14 });
    writer[Symbol.dispose]();
    expect(prefix.bytes).toEqual(Uint8Array.of(66, 90, 104, 49, 23, 114, 69, 56));
    expect(() => writer.step(empty, 8, true)).toThrow("closed");

    using active = native.createBzipWriter!(limits);
    native[Symbol.dispose]();
    expect(() => active.step(empty, 8, true)).toThrow("disposed");
  });
});
