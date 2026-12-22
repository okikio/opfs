/** The same complete sequence and failure tests run through each foreign delivery. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import { createFormatLedger, createLegacyLz4Encoder, createLz4SequenceDecoder } from "#src/codec/lz4/mod.ts";
import type { Native } from "#src/native/types.ts";
import { expectBytes } from "#tests/harness/bytes.ts";
import { lz4Frames } from "#tests/harness/lz4-frame.ts";

function join(parts: readonly Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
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

export async function lz4SequenceEquivalence(native: Native): Promise<void> {
  const open = native.createLz4SequenceSession;
  if (!open) throw new Error("Expected a whole-sequence LZ4 backend.");
  const text = await readFile(new URL("../../crates/core/tests/fixtures/lz4-frame.tsv", import.meta.url), "utf8");
  const fixtures = lz4Frames(text);
  const linked = fixtures.find(({ profile }) => profile === "linked")!;
  const unchecked = fixtures.find(({ profile }) => profile === "unchecked")!;
  // The skipped payload holds modern frame magic to check that no nested frame is inferred.
  const skip = Uint8Array.of(0x5f, 0x2a, 0x4d, 0x18, 4, 0, 0, 0, 0x04, 0x22, 0x4d, 0x18);
  const wire = join([linked.wire, skip, unchecked.wire, linked.wire]);
  const expected = join([linked.plain, unchecked.plain, linked.plain]);
  const limits = { maxFrames: 4, maxBlockBytes: 65536, maxSourceBytes: wire.length, maxDecodedBytes: expected.length };

  for (const size of [17, 241, wire.length]) {
    const source = chunks(wire, size);
    const options = { ...limits, outputChunkBytes: 419, maxInputChunkBytes: size };
    const decoder = createLz4SequenceDecoder(source, { ...options, native, sequenceBackend: "native" });
    const portable = createLz4SequenceDecoder(chunks(wire, size), options);
    for (const reader of [decoder, portable]) {
      expectBytes(new Uint8Array(await new Response(reader.stream).arrayBuffer()), expected, "complete sequence");
    }
    expect(await decoder.finished).toEqual(await portable.finished);
    expect(await decoder.finished).toMatchObject({ frames: 3, verifiedFrames: 2, skippedFrames: 1, skippedBytes: 4 });
    expect(source.locked).toBe(false);
  }

  using grant = open(limits);
  const first = grant.offer(wire, 239, true);
  expect(first).toMatchObject({ status: "admit", decodedBlockBytes: 65536, decodedBytes: 0, frames: 0 });
  expect(first.bytes.length).toBe(0);
  expect(() => grant.offer(wire.subarray(first.read), 239, true, 65535)).toThrow("work");
  grant[Symbol.dispose]();
  expect(() => grant.offer(new Uint8Array(), 239, true)).toThrow("closed");

  const damaged = linked.wire.slice();
  damaged[damaged.length - 1] = damaged[damaged.length - 1]! ^ 1;
  const refused = [
    { wire: join([unchecked.wire, damaged]), code: "checksum-mismatch", options: {} },
    { wire: join([unchecked.wire, skip.slice(0, -1)]), code: "invalid-archive", options: {} },
    { wire: join([unchecked.wire, skip]), code: "budget-exceeded", options: { maxFrames: 1 } },
    {
      wire: join([unchecked.wire, linked.wire]),
      code: "budget-exceeded",
      options: { ledger: createFormatLedger({ maxDecodedBytes: unchecked.plain.length }) },
    },
  ] as const;
  for (const entry of refused) {
    const source = chunks(entry.wire, 11);
    const decoder = createLz4SequenceDecoder(source, { ...entry.options, native, sequenceBackend: "native" });
    const reader = decoder.stream.getReader();
    try {
      expect((await reader.read()).value).toEqual(unchecked.plain);
      let read = reader.read();
      while (await read.then((next) => !next.done, () => false)) read = reader.read();
      await expect(read).rejects.toMatchObject({ code: entry.code });
      await expect(decoder.finished).rejects.toMatchObject({ code: entry.code });
      expect(source.locked).toBe(false);
    } finally {
      reader.releaseLock();
    }
  }

  const source = chunks(wire, 31);
  const decoder = createLz4SequenceDecoder(source, { native, sequenceBackend: "native" });
  const reader = decoder.stream.getReader();
  expect((await reader.read()).value?.length).toBeGreaterThan(0);
  await reader.cancel();
  reader.releaseLock();
  expect(await decoder.finished).toMatchObject({ status: "cancelled", frames: 0, verifiedFrames: 0 });
  expect(source.locked).toBe(false);
}

/** Check that foreign grants can admit a full 8 MiB legacy block and resume the next member. */
export async function lz4MixedSequenceEquivalence(native: Native): Promise<void> {
  const open = native.createLz4SequenceSession;
  if (!open) throw new Error("Expected a mixed LZ4 sequence backend.");
  const plain = new Uint8Array(8 * 1024 * 1024).fill(97);
  const writer = createLegacyLz4Encoder(new Blob([plain]).stream(), { maxInputChunkBytes: plain.length });
  const legacy = new Uint8Array(await new Response(writer.stream).arrayBuffer());
  await writer.finished;
  const modern = Uint8Array.of(4, 34, 77, 24, 96, 64, 130, 1, 0, 0, 128, 98, 0, 0, 0, 0);
  const skip = Uint8Array.of(95, 42, 77, 24, 1, 0, 0, 0, 99);
  const tail = Uint8Array.of(2, 33, 76, 24, 2, 0, 0, 0, 16, 99);
  const wire = join([legacy, modern, skip, tail]);
  const limits = { allowLegacy: true, maxFrames: 4, maxSourceBytes: wire.length, maxDecodedBytes: plain.length + 2 };

  using grant = open(limits);
  const first = grant.offer(wire, 31, true);
  expect(first).toMatchObject({ status: "admit", decodedBlockBytes: plain.length, decodedBytes: 0, legacyFrames: 0 });
  expect(first.bytes.length).toBe(0);
  expect(() => grant.offer(wire.subarray(first.read), 31, true, plain.length - 1)).toThrow("work");

  const source = chunks(wire, 8191);
  const decoder = createLz4SequenceDecoder(source, { ...limits, native, sequenceBackend: "native" });
  const expected = join([plain, Uint8Array.of(98, 99)]);
  expectBytes(new Uint8Array(await new Response(decoder.stream).arrayBuffer()), expected, "mixed native sequence");
  expect(await decoder.finished).toMatchObject({
    status: "complete",
    frames: 1,
    verifiedFrames: 0,
    legacyFrames: 2,
    skippedFrames: 1,
    skippedBytes: 1,
    blocks: 3,
    work: { sourceBytes: wire.length, decodedBytes: expected.length, outputBytes: expected.length },
  });
  expect(source.locked).toBe(false);

  const denied = chunks(wire, 8191);
  const limited = createLz4SequenceDecoder(denied, {
    ...limits,
    native,
    sequenceBackend: "native",
    ledger: createFormatLedger({ maxDecodedBytes: plain.length - 1 }),
  });
  const reader = limited.stream.getReader();
  try {
    await expect(reader.read()).rejects.toMatchObject({ code: "budget-exceeded" });
    await expect(limited.finished).rejects.toMatchObject({ code: "budget-exceeded" });
    expect(denied.locked).toBe(false);
  } finally {
    reader.releaseLock();
  }
}
