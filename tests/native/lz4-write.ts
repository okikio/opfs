/** Shared writer contract exercised by actual addons, C libraries and Wasm artifacts. @module */
import { throws } from "node:assert/strict";
import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import corpus from "#tests/fixtures/lz4/dictionary.json" with { type: "json" };
import {
  createFormatLedger,
  createLegacyLz4Decoder,
  createLegacyLz4Encoder,
  createLz4Decoder,
  createLz4Encoder,
  type Lz4EncoderOptionsType,
} from "#src/codec/lz4/mod.ts";
import type { Native } from "#src/native/types.ts";
import { linkedWritePlain } from "#tests/harness/lz4-linked-write.ts";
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

/** Compare a complete buffered frame against the portable writer with real thread lanes. */
export async function lz4ParallelWriteEquivalence(native: Native): Promise<void> {
  const write = native.writeLz4FrameParallel;
  if (!write) throw new Error("Expected a native LZ4 threaded writer.");
  let state = 0x167fa227;
  const shared = new Uint8Array(new SharedArrayBuffer(5 * 65536 + 29)).subarray(3, -3);
  for (let index = 0; index < shared.length; index++) {
    if (Math.floor(index / 65536) % 2 === 0) {
      shared[index] = index % 29;
    } else {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      shared[index] = state;
    }
  }
  const input = shared.slice();
  const options = { contentSize: input.length };
  const { wire, receipt } = await encode(input, 1741, options);
  for (const workers of [1, 2, 4]) {
    const backing = workers === 4 ? shared : input;
    const result = write(backing, wire.length, { ...options, workers });
    expectBytes(result.bytes, wire, `complete threaded LZ4 frame on ${workers} workers`);
    expect(result).toMatchObject({
      read: input.length,
      status: "done",
      inputBytes: input.length,
      outputBytes: wire.length,
      compressedBlocks: receipt.compressedBlocks,
      storedBlocks: receipt.storedBlocks,
    });
  }
  expectBytes(shared, input, "source remains owned and unchanged");
  throws(() => write(input, wire.length - 1, { ...options, workers: 4 }), { code: "budget-exceeded" });
  throws(() => write(input, wire.length, { maxBlocks: 0 }), { code: "budget-exceeded" });
  throws(() => write(input, wire.length, { maxDecodedBytes: input.length - 1 }), { code: "budget-exceeded" });
  throws(() => write(input, wire.length, { contentSize: input.length - 1 }), { code: "invalid-archive" });
  expect(() => write(input, wire.length, { workers: 1.5 })).toThrow("worker count");
  expect(() => write(input, 64 * 1024 * 1024 + 1)).toThrow("capacity");

  const empty = new Uint8Array();
  const stored = await encode(empty, 1, { strategy: "stored", blockChecksum: false, contentChecksum: false });
  const framed = write(empty, stored.wire.length, { strategy: "stored", blockChecksum: false, contentChecksum: false });
  expectBytes(framed.bytes, stored.wire, "empty frame without checksums");
}

/** Drive the ordinary stream entry point through native threaded spans and cancellation. */
export async function lz4ThreadedWriteEquivalence(native: Native): Promise<void> {
  const open = native.createLz4ThreadedWriter;
  if (!open) throw new Error("Expected an incremental native threaded LZ4 writer.");
  let state = 0x176ab343;
  const plain = Uint8Array.from({ length: 6 * 65536 + 21 }, (_, index) => {
    if (Math.floor(index / 65536) % 2 === 0) return index % 53;
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state;
  });
  for (
    const [workers, inputChunk, outputChunkBytes] of [[1, 16319, 71], [2, 1331, 47], [4, plain.length, 65536]] as const
  ) {
    const options = { contentSize: plain.length, outputChunkBytes, maxInputChunkBytes: inputChunk };
    const local = await encode(plain, inputChunk, options);
    const threaded = await encode(plain, inputChunk, {
      ...options,
      native,
      encoderBackend: "native",
      nativeWorkers: workers,
    });
    expectBytes(threaded.wire, local.wire, `incremental native frame with ${workers} workers`);
    expect(threaded.receipt).toEqual(local.receipt);
  }

  let opened = 0;
  let closed = 0;
  const observed: Native = {
    ...native,
    createLz4ThreadedWriter(limits, workers) {
      opened++;
      const writer = open(limits, workers);
      return {
        step: writer.step.bind(writer),
        [Symbol.dispose]() {
          closed++;
          writer[Symbol.dispose]();
        },
      };
    },
  };
  const input = chunks(plain, 65536);
  const encoder = createLz4Encoder(input, {
    native: observed,
    encoderBackend: "native",
    nativeWorkers: 2,
    outputChunkBytes: 17,
  });
  const reader = encoder.stream.getReader();
  try {
    expect(opened).toBe(0);
    expect((await reader.read()).value?.length).toBe(7);
    expect((await reader.read()).value?.length).toBe(17);
    await reader.cancel("caller stopped after the first data prefix");
    expect(await encoder.finished).toMatchObject({ status: "cancelled", compressedBlocks: 1 });
    expect({ opened, closed }).toEqual({ opened: 1, closed: 1 });
    expect(input.locked).toBe(false);
  } finally {
    reader.releaseLock();
  }

  const ledger = createFormatLedger({ maxOutputBytes: 7 });
  const source = chunks(plain, 65536);
  const budgeted = createLz4Encoder(source, { native, encoderBackend: "native", nativeWorkers: 2, ledger });
  const budgetReader = budgeted.stream.getReader();
  try {
    expect((await budgetReader.read()).value?.length).toBe(7);
    await expect(budgetReader.read()).rejects.toMatchObject({ code: "budget-exceeded" });
    await expect(budgeted.finished).rejects.toMatchObject({ code: "budget-exceeded" });
    expect(source.locked).toBe(false);
  } finally {
    budgetReader.releaseLock();
  }
  expect(() => createLz4Encoder(chunks(plain, 64), { nativeWorkers: 4 })).toThrow("backend");
  expect(() => open({}, 5)).toThrow("worker count");
}

/** Compare native frames to the same preset through the portable writer, including ordered native batches. */
export async function lz4DictionaryWriteEquivalence(native: Native, nativeWorkers?: number) {
  const sample = decodeBase64(corpus.plain);
  const preset = decodeBase64(corpus.dictionary);
  const plain = nativeWorkers === undefined ? sample : Uint8Array.from(
    { length: 4 * 65536 + sample.length },
    (_, i) => sample[i % sample.length]!,
  );
  for (const id of [corpus.id, 0, undefined]) {
    const bytes = new Uint8Array(70 * 1024);
    bytes.fill(0xa5);
    bytes.set(preset, bytes.length - preset.length);
    const options = {
      dictionary: { bytes, ...(id === undefined ? {} : { id }) },
      ...(id === 0 ? {} : { contentSize: plain.length }),
      outputChunkBytes: 83,
    };
    const reference = await encode(plain, 113, options);
    const source = chunks(plain, 2791);
    const writer = createLz4Encoder(source, {
      ...options,
      native,
      encoderBackend: "native",
      ...(nativeWorkers === undefined ? {} : { nativeWorkers }),
    });
    bytes.fill(0);
    const wire = new Uint8Array(await new Response(writer.stream).arrayBuffer());
    expectBytes(wire, reference.wire, "native dictionary frame parity");
    expect((await writer.finished).compressedBlocks).toBe(nativeWorkers === undefined ? 1 : 5);
    expect(source.locked).toBe(false);
    const reader = createLz4Decoder(chunks(wire, 19), {
      dictionary: (requested) => {
        expect(requested).toBe(id);
        return preset;
      },
    });
    expectBytes(new Uint8Array(await new Response(reader.stream).arrayBuffer()), plain, "native dictionary plaintext");
    expect((await reader.finished).header?.dictionaryId).toBe(id);
  }
}

/** Check output parity across stored-to-linked references, presets, and native batch boundaries. */
export async function lz4LinkedWriteEquivalence(native: Native, nativeWorkers?: number) {
  const plain = linkedWritePlain();
  for (const dictionary of [undefined, { id: 0, bytes: plain.slice(3, 515) }]) {
    const options: Lz4EncoderOptionsType = {
      blockMode: "linked",
      ...(dictionary ? { dictionary } : {}),
      contentSize: plain.length,
      outputChunkBytes: 773,
    };
    const reference = await encode(plain, 1831, options);
    const actual = await encode(plain, 17009, {
      ...options,
      native,
      encoderBackend: "native",
      ...(nativeWorkers ? { nativeWorkers } : {}),
    });
    expectBytes(actual.wire, reference.wire, "native linked frame parity");
    expect(actual.receipt).toMatchObject({ compressedBlocks: dictionary ? 5 : 4, storedBlocks: dictionary ? 0 : 1 });
    const reader = createLz4Decoder(chunks(actual.wire, 4096), {
      ...(dictionary ? { dictionary: () => dictionary.bytes } : {}),
    });
    expectBytes(
      new Uint8Array(await new Response(reader.stream).arrayBuffer()),
      plain,
      "native linked frame plaintext",
    );
    expect((await reader.finished).header?.independent).toBe(false);

    if (!dictionary && nativeWorkers && native.writeLz4FrameParallel) {
      const buffered = native.writeLz4FrameParallel(plain, plain.length + 128, {
        blockMode: "linked",
        workers: nativeWorkers,
        contentSize: plain.length,
      });
      expectBytes(buffered.bytes, reference.wire, "buffered native linked frame parity");
    }
  }
}

/** Write complete preset frames without retaining a native session. */
export async function lz4BufferedPresetEquivalence(native: Native): Promise<void> {
  const write = native.writeLz4FrameParallel;
  if (!write) throw new Error("Expected a native LZ4 buffered writer.");
  const plain = linkedWritePlain();
  const preset = new Uint8Array(new SharedArrayBuffer(65543)).subarray(2, -3);
  preset.set(plain.subarray(0, 65536), preset.length - 65536);
  const saved = preset.slice();
  for (const blockMode of ["independent", "linked"] as const) {
    for (const id of [undefined, 0, 0xfedcba98]) {
      const dictionary = { bytes: preset, ...(id === undefined ? {} : { id }) };
      const options = { blockMode, dictionary, contentSize: plain.length };
      const { wire, receipt } = await encode(plain, 17009, options);
      for (const workers of [1, 2, 4]) {
        const result = write(plain, wire.length, { ...options, workers });
        expectBytes(result.bytes, wire, "buffered native preset frame parity");
        expect(result).toMatchObject({
          status: "done",
          inputBytes: plain.length,
          compressedBlocks: receipt.compressedBlocks,
          storedBlocks: receipt.storedBlocks,
        });
      }
      throws(() => write(plain, wire.length - 1, options), { code: "budget-exceeded" });
      const reader = createLz4Decoder(chunks(wire, 4096), {
        dictionary(requested) {
          expect(requested).toBe(id);
          return saved;
        },
      });
      expectBytes(new Uint8Array(await new Response(reader.stream).arrayBuffer()), plain, "buffered preset plaintext");
      expect((await reader.finished).header?.dictionaryId).toBe(id);
    }
  }
  expectBytes(preset, saved, "preset remains unchanged");
  expect(() => write(plain, plain.length + 128, { dictionary: { id: -1, bytes: preset } })).toThrow(RangeError);
}

/** Drive an 8 MiB block and a short tail through the host's raw decode kernel. */
export async function lz4LegacyReadEquivalence(native: Native): Promise<void> {
  const plain = new Uint8Array(8 * 1024 * 1024 + 17).fill(77);
  const writer = createLegacyLz4Encoder(chunks(plain, 65521));
  const reader = createLegacyLz4Decoder(writer.stream, { native });
  expectBytes(new Uint8Array(await new Response(reader.stream).arrayBuffer()), plain, "legacy native block decoding");
  expect(await writer.finished).toMatchObject({ compressedBlocks: 2, storedBlocks: 0 });
  expect(await reader.finished).toMatchObject({ blocks: 2, integrity: "not-provided" });
}

/** The whole-frame session must admit an 8 MiB block and report an exact native receipt. */
export async function lz4LegacyFrameEquivalence(native: Native): Promise<void> {
  const plain = new Uint8Array(8 * 1024 * 1024 + 17).fill(77);
  plain.set(new TextEncoder().encode("ending short tail"), plain.length - 17);
  const reference = createLegacyLz4Encoder(chunks(plain, 31337));
  const expected = new Uint8Array(await new Response(reference.stream).arrayBuffer());
  await reference.finished;

  const source = chunks(plain, 17003);
  const writer = createLegacyLz4Encoder(source, { native, encoderBackend: "native", outputChunkBytes: 131 });
  const wire = new Uint8Array(await new Response(writer.stream).arrayBuffer());
  expectBytes(wire, expected, "whole native legacy frame parity");
  expect(await writer.finished).toMatchObject({ status: "complete", compressedBlocks: 2, storedBlocks: 0 });
  expect(source.locked).toBe(false);

  const encoded = chunks(wire, 213);
  const reader = createLegacyLz4Decoder(encoded, { native, frameBackend: "native" });
  expectBytes(new Uint8Array(await new Response(reader.stream).arrayBuffer()), plain, "whole native legacy plaintext");
  expect(await reader.finished).toMatchObject({
    status: "complete",
    blocks: 2,
    verifiedBlocks: 0,
    integrity: "not-provided",
    work: { decodedBytes: plain.length },
  });
  expect(encoded.locked).toBe(false);

  const limited = createLegacyLz4Decoder(chunks(wire, 653), {
    native,
    frameBackend: "native",
    maxBlockBytes: 8 * 1024 * 1024 - 1,
  });
  await expect(new Response(limited.stream).arrayBuffer()).rejects.toThrow("admitted work");
  await expect(limited.finished).rejects.toThrow("admitted work");
  const ledger = createFormatLedger({ maxDecodedBytes: 8 * 1024 * 1024 - 1 });
  const governed = createLegacyLz4Decoder(chunks(wire, 653), { native, frameBackend: "native", ledger });
  await expect(new Response(governed.stream).arrayBuffer()).rejects.toThrow("limit");
  await expect(governed.finished).rejects.toThrow("limit");
  expect(ledger.inspect().outputBytes).toBe(0);

  using frame = native.createLegacyLz4FrameDecoder!();
  expect(() => frame.step(wire.subarray(0, 3), 9, true)).toThrow("frame or span is invalid");
  using empty = native.createLegacyLz4Writer!();
  expectBytes(empty.step(new Uint8Array(), 4, true).bytes, Uint8Array.of(2, 33, 76, 24), "native empty legacy frame");
}

/** Four full blocks exercise all native lanes, including one incompressible literal packet. */
export async function lz4LegacyBufferedEquivalence(native: Native): Promise<void> {
  const write = native.writeLegacyLz4FrameParallel;
  const read = native.readLegacyLz4FrameParallel;
  if (!write || !read) throw new Error("Expected both native legacy LZ4 buffered operations.");
  const block = 8 * 1024 * 1024;
  const plain = new Uint8Array(new SharedArrayBuffer(4 * block + 6)).subarray(3, -3);
  plain.fill(77);
  let random = 0x2f7ac149;
  for (let index = block; index < 2 * block; index++) {
    random ^= random << 13;
    random ^= random >>> 17;
    random ^= random << 5;
    plain[index] = random;
  }
  const portable = createLegacyLz4Encoder(chunks(plain, 65521));
  const expected = new Uint8Array(await new Response(portable.stream).arrayBuffer());
  await portable.finished;
  for (const workers of [1, 2, 4]) {
    const written = write(plain, expected.length, { workers });
    expectBytes(written.bytes, expected, "legacy buffered frame parity");
    expect(written).toMatchObject({
      status: "done",
      inputBytes: plain.length,
      outputBytes: expected.length,
      compressedBlocks: 4,
      storedBlocks: 0,
    });
    const decoded = read(written.bytes, plain.length, { workers });
    expectBytes(decoded.bytes, plain, "legacy buffered plaintext");
    expect(decoded).toMatchObject({
      status: "done",
      decodedBytes: plain.length,
      blocks: 4,
      verifiedBlocks: 0,
      header: { independent: true, blockBytes: block, blockChecksum: false, contentChecksum: false },
    });
  }
  throws(() => write(plain, expected.length - 1, { workers: 2 }), { code: "budget-exceeded" });
  throws(() => read(expected, plain.length - 1, { workers: 2 }), { code: "budget-exceeded" });
  throws(() => read(expected, plain.length, { maxBlockBytes: block - 1 }), { code: "budget-exceeded" });
  throws(() => read(expected, plain.length, { workers: 5 }), RangeError);
  const empty = write(new Uint8Array(), 4);
  expectBytes(empty.bytes, Uint8Array.of(2, 33, 76, 24), "empty legacy buffered frame");
  expect(read(empty.bytes, 0).bytes.length).toBe(0);
  const short = plain.subarray(0, 17);
  expectBytes(read(write(short, 64).bytes, short.length).bytes, short, "short legacy buffered frame");
}
