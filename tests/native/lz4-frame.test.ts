import { readFile } from "node:fs/promises";
import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import { createFormatLedger, createLz4Decoder } from "#src/codec/lz4/mod.ts";
import type { Lz4FrameLimitsType } from "#src/native/lz4.ts";
import { lz4Frames } from "#tests/harness/lz4-frame.ts";
import { lz4NativeDictionaries } from "./lz4-dictionary.ts";
import { lz4MixedSequenceEquivalence, lz4SequenceEquivalence } from "./lz4-sequence.ts";
import corpus from "#tests/fixtures/lz4/independent.json" with { type: "json" };
import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { lz4FrameAdmission, lz4FrameEquivalence } from "./lz4-frame.ts";

async function linkedLz4() {
  const text = await readFile(new URL("../../crates/core/tests/fixtures/lz4-frame.tsv", import.meta.url), "utf8");
  return lz4Frames(text).find(({ profile }) => profile === "linked")!;
}

function chunks(wire: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === wire.length) return controller.close();
      const end = Math.min(offset + size, wire.length);
      controller.enqueue(wire.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

async function bytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe("native LZ4 frames in private Wasm", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`verifies independent full frames through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await lz4FrameEquivalence(native);
        await lz4FrameAdmission(native);
      });
    }
  }
});

describe("native LZ4 sequences in private Wasm", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`decodes native LZ4 sequences through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await lz4SequenceEquivalence(native);
        await lz4MixedSequenceEquivalence(native);
      });
      it(`resolves whole LZ4 frame and sequence dictionaries through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        await lz4NativeDictionaries(native);
      });
    }
  }
});

describe("public native LZ4 stream", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`matches portable output and receipts through ${delivery} ${variant} Wasm`, async () => {
        using native = await openWasm(delivery, variant);
        const { wire, plain } = await linkedLz4();
        const options = { maxInputChunkBytes: wire.length, outputChunkBytes: 259 };
        const portable = createLz4Decoder(chunks(wire, 239), options);
        const actual = createLz4Decoder(chunks(wire, 239), { ...options, native, frameBackend: "native" });
        expect(await bytes(portable.stream)).toEqual(plain);
        expect(await bytes(actual.stream)).toEqual(plain);
        expect(await actual.finished).toEqual(await portable.finished);
      });
    }
  }

  it("splits a large producer chunk into bounded native calls without charging new reads", async () => {
    using native = await openWasm("file", "scalar");
    const fixture = corpus.frames.independent;
    const wire = decodeBase64(fixture.archive);
    const plain = decodeBase64(fixture.body);
    expect(wire.length).toBeGreaterThan(65536);
    const decoder = createLz4Decoder(chunks(wire, wire.length), {
      native,
      frameBackend: "native",
      maxInputChunkBytes: wire.length,
      outputChunkBytes: 1023,
    });
    expect(await bytes(decoder.stream)).toEqual(plain);
    expect((await decoder.finished).work).toEqual({
      sourceBytes: wire.length,
      requests: 2,
      decodedBytes: plain.length,
      outputBytes: plain.length,
    });
  });

  it("refuses a grant before native execution and releases the source and frame", async () => {
    using native = await openWasm("file", "scalar");
    const { wire } = await linkedLz4();
    const ledger = createFormatLedger({ maxDecodedBytes: 65535 });
    let grants = 0;
    let closed = 0;
    const wrapped = {
      ...native,
      createLz4FrameDecoder(limits: Lz4FrameLimitsType = {}) {
        const frame = native.createLz4FrameDecoder!(limits);
        return {
          step: frame.step.bind(frame),
          offer(input: Uint8Array, capacity: number, final: boolean, grant?: number) {
            if (grant !== undefined) grants++;
            return frame.offer!(input, capacity, final, grant);
          },
          [Symbol.dispose]() {
            closed++;
            frame[Symbol.dispose]();
          },
        };
      },
    };
    const source = chunks(wire, 239);
    const result = createLz4Decoder(source, { native: wrapped, frameBackend: "native", ledger });
    expect(source.locked).toBe(false);
    await expect(bytes(result.stream)).rejects.toMatchObject({ code: "budget-exceeded" });
    await expect(result.finished).rejects.toMatchObject({ code: "budget-exceeded" });
    expect({ grants, closed, locked: source.locked }).toEqual({ grants: 0, closed: 1, locked: false });
    expect(ledger.inspect()).toMatchObject({ decodedBytes: 0, outputBytes: 0 });
  });

  it("tracks decoded work ahead of returned work when a reader cancels a partial block", async () => {
    using native = await openWasm("file", "scalar");
    const { wire, plain } = await linkedLz4();
    const source = chunks(wire, wire.length);
    const decoder = createLz4Decoder(source, { native, frameBackend: "native", outputChunkBytes: 31 });
    const reader = decoder.stream.getReader();
    expect((await reader.read()).value).toEqual(plain.subarray(0, 31));
    await reader.cancel();
    reader.releaseLock();
    expect(await decoder.finished).toMatchObject({
      status: "cancelled",
      integrity: "checksum-pending",
      work: { decodedBytes: 65536, outputBytes: 31 },
    });
    expect(source.locked).toBe(false);
  });
});
