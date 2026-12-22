import { describe, it } from "node:test";
import { expect } from "@std/expect";
import {
  createLegacyLz4Decoder,
  createLegacyLz4Encoder,
  createLz4Decoder,
  createLz4SequenceDecoder,
} from "#src/codec/lz4/mod.ts";
import { expectBytes } from "#tests/harness/bytes.ts";

/** One literal 'a' in the final block of a legacy frame. */
const literal = Uint8Array.of(2, 33, 76, 24, 2, 0, 0, 0, 16, 97);

/** A modern independent 64 KiB frame with one stored byte and no content checksum. */
const modern = [4, 34, 77, 24, 96, 64, 130, 1, 0, 0, 128, 98, 0, 0, 0, 0];

describe("legacy LZ4 members in a mixed sequence", () => {
  it("hands split magic words to the next member and charges each byte once", async () => {
    const skip = [95, 42, 77, 24, 2, 0, 0, 0, 17, 19];
    const wire = Uint8Array.of(...literal, ...modern, ...literal, ...skip, ...literal, ...literal);
    const source = ReadableStream.from(Array.from(wire, (byte) => Uint8Array.of(byte)));
    const decoder = createLz4SequenceDecoder(source, {
      allowLegacy: true,
      maxFrames: 6,
      maxSourceBytes: wire.length,
      maxDecodedBytes: 5,
      maxBlocks: 5,
    });
    expectBytes(
      new Uint8Array(await new Response(decoder.stream).arrayBuffer()),
      Uint8Array.of(97, 98, 97, 97, 97),
      "mixed members in wire order",
    );
    expect(await decoder.finished).toMatchObject({
      status: "complete",
      frames: 1,
      legacyFrames: 4,
      verifiedFrames: 0,
      skippedFrames: 1,
      skippedBytes: 2,
      work: { sourceBytes: wire.length, decodedBytes: 5 },
    });
    expect(source.locked).toBe(false);
  });

  it("accepts the Linux end word and refuses partial or over-budget members", async () => {
    const wire = Uint8Array.of(...literal, 0, 0, 0, 0, ...modern);
    const decoder = createLz4SequenceDecoder(new Blob([wire]).stream(), { allowLegacy: true });
    expectBytes(
      new Uint8Array(await new Response(decoder.stream).arrayBuffer()),
      Uint8Array.of(97, 98),
      "Linux marker",
    );
    expect(await decoder.finished).toMatchObject({ frames: 1, legacyFrames: 1 });

    for (
      const [bytes, options, code] of [
        [wire, {}, "unsupported-profile"],
        [wire, { allowLegacy: true, maxFrames: 1 }, "budget-exceeded"],
        [wire, { allowLegacy: true, maxDecodedBytes: 1 }, "budget-exceeded"],
        [Uint8Array.of(...literal, ...modern.slice(0, 3)), { allowLegacy: true }, "invalid-archive"],
        [Uint8Array.of(...literal, ...literal.subarray(4)), { allowLegacy: true }, "invalid-archive"],
      ] as const
    ) {
      const source = new Blob([bytes]).stream();
      const failed = createLz4SequenceDecoder(source, options);
      await expect(new Response(failed.stream).arrayBuffer()).rejects.toBeDefined();
      await expect(failed.finished).rejects.toMatchObject({ code });
      expect(source.locked).toBe(false);
    }
  });

  it("releases source ownership when the requested mixed sequence backend is absent", async () => {
    const source = new Blob([literal]).stream();
    const decoder = createLz4SequenceDecoder(source, { allowLegacy: true, sequenceBackend: "native" });
    await expect(new Response(decoder.stream).arrayBuffer()).rejects.toThrow(
      "This backend has no native LZ4 sequence reader.",
    );
    await expect(decoder.finished).rejects.toThrow("This backend has no native LZ4 sequence reader.");
    expect(source.locked).toBe(false);
  });
});

describe("legacy LZ4 frame boundaries", () => {
  it("accepts EOF or a Linux zero word and reports no checksum", async () => {
    for (const wire of [literal, Uint8Array.of(...literal, 0, 0, 0, 0)]) {
      const input = ReadableStream.from([...wire].map((byte) => Uint8Array.of(byte)));
      const reader = createLegacyLz4Decoder(input);
      expectBytes(new Uint8Array(await new Response(reader.stream).arrayBuffer()), Uint8Array.of(97), "one literal");
      expect(await reader.finished).toMatchObject({ status: "complete", integrity: "not-provided", blocks: 1 });
      expect(input.locked).toBe(false);
    }
  });

  it("rejects partial sizes, truncated blocks, short nonterminal blocks, and data after a Linux zero word", async () => {
    for (
      const wire of [
        literal.subarray(0, 7),
        literal.subarray(0, 9),
        Uint8Array.of(...literal, ...literal.subarray(4)),
        Uint8Array.of(...literal, 0, 0, 0, 0, 1),
        Uint8Array.of(...literal.subarray(0, 4), 255, 255, 255, 255),
      ]
    ) {
      const reader = createLegacyLz4Decoder(new Blob([wire]).stream());
      const results = await Promise.allSettled([new Response(reader.stream).arrayBuffer(), reader.finished]);
      expect(results.map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    }
  });

  it("enforces independent reader and writer budgets and keeps legacy selection explicit", async () => {
    const reader = createLegacyLz4Decoder(new Blob([literal]).stream(), { maxBlocks: 0 });
    const writer = createLegacyLz4Encoder(new Blob([Uint8Array.of(97)]).stream(), {
      maxOutputBytes: literal.length - 1,
    });
    for (const codec of [reader, writer]) {
      await expect(new Response(codec.stream).arrayBuffer()).rejects.toThrow(/limit|maxBlocks/);
      await expect(codec.finished).rejects.toThrow(/limit|maxBlocks/);
    }
    const modern = createLz4Decoder(new Blob([literal]).stream());
    await expect(new Response(modern.stream).arrayBuffer()).rejects.toThrow("Only one modern");
  });

  it("unlocks the source when a consumer stops before EOF", async () => {
    let cancelled = false;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(literal);
      },
      cancel() {
        cancelled = true;
      },
    });
    const decoder = createLegacyLz4Decoder(input);
    const reader = decoder.stream.getReader();
    expect((await reader.read()).value).toEqual(Uint8Array.of(97));
    await reader.cancel();
    expect(await decoder.finished).toMatchObject({ status: "cancelled", blocks: 1 });
    expect(cancelled).toBe(true);
    expect(input.locked).toBe(false);
  });

  it("refuses native framing when the requested binding has no legacy session", async () => {
    const source = new Blob([literal]).stream();
    expect(() => createLegacyLz4Encoder(source, { encoderBackend: "native" })).toThrow("no native legacy");
    const decoder = createLegacyLz4Decoder(source, { frameBackend: "native" });
    await expect(new Response(decoder.stream).arrayBuffer()).rejects.toThrow("no native legacy");
    await expect(decoder.finished).rejects.toThrow("no native legacy");
    expect(source.locked).toBe(false);
  });
});
