/** Shared writer contract exercised by actual addons, C libraries and Wasm artifacts. @module */
import { expect } from "@std/expect";
import { createFormatLedger, createLz4Encoder, type Lz4EncoderOptionsType } from "#src/codec/lz4/mod.ts";
import type { Native } from "#src/native/types.ts";
import { expectBytes } from "#tests/harness/bytes.ts";

function chunks(plain: Uint8Array, maximum: number): ReadableStream<Uint8Array> {
  let read = 0;
  return new ReadableStream({
    pull(controller) {
      if (read === plain.length) return controller.close();
      const end = Math.min(plain.length, read + maximum);
      controller.enqueue(plain.subarray(read, end));
      read = end;
    },
  }, { highWaterMark: 0 });
}

async function encode(input: Uint8Array, inputChunk: number, options: Lz4EncoderOptionsType) {
  const source = chunks(input, inputChunk);
  const encoder = createLz4Encoder(source, options);
  const wire = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
  const receipt = await encoder.finished;
  expect(source.locked).toBe(false);
  return { wire, receipt };
}

export async function lz4WriteEquivalence(native: Native): Promise<void> {
  if (!native.createLz4Writer) throw new Error("Expected a native LZ4 writer.");
  let state = 0x167fa227;
  const plain = Uint8Array.from({ length: 2 * 65536 + 123 }, (_, index) => {
    if (index < 65536) return index % 37;
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state & 255;
  });
  for (
    const [input, strategy, inputChunk, outputChunkBytes, blockBytes] of [
      [plain, "fast", plain.length, 127, 65536],
      [plain, "stored", 1171, 493, 262144],
      [plain.subarray(0, 21), "fast", 1, 1, 65536],
      [new Uint8Array(), "stored", 1, 1, 65536],
    ] as const
  ) {
    const options = {
      strategy,
      blockBytes,
      outputChunkBytes,
      contentSize: input.length,
      maxInputChunkBytes: inputChunk,
      blockChecksum: strategy === "fast",
      contentChecksum: true,
    };
    const reference = await encode(input, inputChunk, options);
    const actual = await encode(input, inputChunk, { ...options, native, encoderBackend: "native" });
    expectBytes(actual.wire, reference.wire, `${strategy}/${input.length}`);
    expect(actual.receipt).toEqual(reference.receipt);
  }

  using raw = native.createLz4Writer({ contentSize: 1, maxSourceBytes: 1 });
  expect(raw.step(Uint8Array.of(1), 0, true)).toMatchObject({ status: "output", read: 0 });
  expect(() => raw.step(Uint8Array.of(1), 65536, false)).toThrow("final span");
  raw[Symbol.dispose]();
  expect(() => raw.step(new Uint8Array(), 1, true)).toThrow("closed");

  for (
    const limits of [
      { maxOutputBytes: 16 },
      { ledger: createFormatLedger({ maxOutputBytes: 16 }) },
      { ledger: createFormatLedger({ maxDecodedBytes: 1 }) },
      { maxBlocks: 0 },
    ]
  ) {
    const source = chunks(plain.subarray(0, 13), 13);
    const encoder = createLz4Encoder(source, { ...limits, native, encoderBackend: "native" });
    const reader = encoder.stream.getReader();
    try {
      expect((await reader.read()).value?.length).toBe(7);
      await expect(reader.read()).rejects.toMatchObject({ code: "budget-exceeded" });
      await expect(encoder.finished).rejects.toMatchObject({ code: "budget-exceeded" });
      expect(source.locked).toBe(false);
    } finally {
      reader.releaseLock();
    }
  }

  // With both plaintext blocks in one source chunk, an exhausted decoded budget must not truncate the first packet.
  const complete = await encode(plain, plain.length, {
    strategy: "stored",
    maxInputChunkBytes: plain.length,
  });
  const ledger = createFormatLedger({ maxDecodedBytes: 65536 });
  const budgeted = createLz4Encoder(chunks(plain, plain.length), {
    strategy: "stored",
    native,
    encoderBackend: "native",
    maxInputChunkBytes: plain.length,
    outputChunkBytes: 511,
    ledger,
  });
  const admitted = new Uint8Array(7 + 4 + 65536 + 4);
  const budgetReader = budgeted.stream.getReader();
  try {
    let at = 0;
    while (at < admitted.length) {
      const next = await budgetReader.read();
      expect(next.done).toBe(false);
      admitted.set(next.value!, at);
      at += next.value!.length;
    }
    await expect(budgetReader.read()).rejects.toMatchObject({ code: "budget-exceeded" });
    await expect(budgeted.finished).rejects.toMatchObject({ code: "budget-exceeded" });
    expectBytes(
      admitted,
      complete.wire.subarray(0, admitted.length),
      "complete first packet before second block refusal",
    );
    expect(ledger.inspect()).toMatchObject({ decodedBytes: 65536, outputBytes: admitted.length });
  } finally {
    budgetReader.releaseLock();
  }

  let disposed = 0;
  const wrapped: Native = {
    ...native,
    createLz4Writer(options) {
      const writer = native.createLz4Writer!(options);
      return {
        step: writer.step.bind(writer),
        [Symbol.dispose]() {
          disposed++;
          writer[Symbol.dispose]();
        },
      };
    },
  };
  const source = chunks(plain, 103);
  const encoder = createLz4Encoder(source, { native: wrapped, encoderBackend: "native", outputChunkBytes: 3 });
  const reader = encoder.stream.getReader();
  try {
    expect((await reader.read()).value?.length).toBe(3);
    await reader.cancel();
    expect(await encoder.finished).toMatchObject({ status: "cancelled", work: { outputBytes: 7, sourceBytes: 0 } });
    expect(disposed).toBe(1);
    expect(source.locked).toBe(false);
  } finally {
    reader.releaseLock();
  }
}
