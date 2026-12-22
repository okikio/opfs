import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { decodeBase64 } from "@std/encoding/base64";
import { createBzipDecoder, createBzipEncoder, createFormatLedger } from "#src/codec/bzip/mod.ts";
import type { BzipEncoderOptionsType } from "#src/codec/bzip/mod.ts";
import { createByteSource } from "#src/source.ts";
import fixture from "../fixtures/bzip/independent.json" with { type: "json" };

async function encode(plain: Uint8Array, options: BzipEncoderOptionsType = {}) {
  const encoder = createBzipEncoder(createByteSource(plain), options);
  const packed = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
  return { packed, receipt: await encoder.finished };
}

describe("bounded pure BZip2 writing", () => {
  for (
    const input of fixture.fixtures.filter(({ name }) =>
      ["empty", "binary", "multiblock", "long-run", "run-boundaries"].includes(name)
    )
  ) {
    it(`writes ${input.name} through the public stream`, async () => {
      const plain = decodeBase64(input.body);
      const { packed, receipt } = await encode(plain, { outputChunkBytes: 31 });
      const decoder = createBzipDecoder(createByteSource(packed));
      const bytes = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
      expect(bytes).toEqual(plain);
      expect((await decoder.finished).verifiedBlocks).toBe(Math.ceil(plain.length / 65536));
      expect(receipt).toMatchObject({
        status: "complete",
        blocks: Math.ceil(plain.length / 65536),
        work: { sourceBytes: plain.length, decodedBytes: plain.length, outputBytes: packed.length },
      });
    });
  }

  it("keeps bit continuity and exact work at the largest first-stage expansion", async () => {
    const plain = Uint8Array.from({ length: 65537 }, (_, index) => (index >>> 2) & 255);
    const reference = await encode(plain);
    const ledger = createFormatLedger();
    const encoder = createBzipEncoder(createByteSource(plain), {
      outputChunkBytes: 29,
      maxSteps: reference.receipt.steps,
      maxOutputBytes: reference.packed.length,
      ledger,
    });
    const reader = encoder.stream.getReader();
    const bytes = new Uint8Array(reference.packed.length);
    let offset = 0;
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      expect(next.value.length <= 29).toBe(true);
      bytes.set(next.value, offset);
      offset += next.value.length;
    }
    expect(bytes).toEqual(reference.packed);
    expect(offset).toBe(bytes.length);
    const { memoryBytes: small, ...result } = await encoder.finished;
    const { memoryBytes: large, ...expected } = reference.receipt;
    expect(result).toEqual(expected);
    expect(large - small).toBe(65536 - 29);
    expect(ledger.inspect()).toEqual(reference.receipt.work);
    const decoder = createBzipDecoder(createByteSource(bytes));
    expect(new Uint8Array(await new Response(decoder.stream).arrayBuffer())).toEqual(plain);
    expect((await decoder.finished).verifiedBlocks).toBe(2);
  });

  it("refuses work and output limits before publishing bytes from that write", async () => {
    const plain = new Uint8Array(300).fill(65);
    for (const options of [{ maxSteps: 33 }, { maxOutputBytes: 1 }, { maxDecodedBytes: 1 }, { maxBlocks: 0 }]) {
      const encoder = createBzipEncoder(createByteSource(plain), options);
      await expect(encoder.stream.getReader().read()).rejects.toMatchObject({ code: "budget-exceeded" });
      await expect(encoder.finished).rejects.toMatchObject({ code: "budget-exceeded" });
    }
    expect(() => createBzipEncoder(createByteSource(plain), { maxMemoryBytes: 0 }))
      .toThrow("BZip2 encoder scratch exceeds memory policy");
  });

  it("joins a borrowed source read after early cancellation", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const plain = new Uint8Array([65, 66, 67]);
    const source = createByteSource(plain);
    const encoder = createBzipEncoder({
      ...source,
      async read(offset, length, options) {
        started.resolve();
        await release.promise;
        return await source.read(offset, length, options);
      },
    });
    const reader = encoder.stream.getReader();
    const reading = reader.read();
    await started.promise;
    await reader.cancel();
    const waiting = { finished: false };
    void encoder.finished.then(() => waiting.finished = true);
    expect(await reading).toMatchObject({ done: true });
    expect(waiting.finished).toBe(false);
    release.resolve();
    expect(await encoder.finished).toMatchObject({
      status: "cancelled",
      blocks: 0,
      work: { sourceBytes: 3, outputBytes: 0 },
    });
  });

  it("keeps a borrowed source failure that follows cancellation", async () => {
    const started = Promise.withResolvers<void>();
    const read = Promise.withResolvers<Uint8Array>();
    const encoder = createBzipEncoder({
      size: 1,
      stability: "provider",
      read() {
        started.resolve();
        return read.promise;
      },
    });
    const reader = encoder.stream.getReader();
    const output = reader.read();
    await started.promise;
    await reader.cancel();
    const failed = new Error("source became unavailable");
    read.reject(failed);
    expect(await output).toMatchObject({ done: true });
    await expect(encoder.finished).rejects.toBe(failed);
  });
});
