import { describe, it } from "node:test";
import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import {
  createFormatLedger,
  createLz4Decoder,
  createLz4Encoder,
  type Lz4EncoderOptionsType,
} from "#src/codec/lz4/mod.ts";
import { expectBytes } from "#tests/harness/bytes.ts";
import corpus from "#tests/fixtures/lz4/independent.json" with { type: "json" };

function chunks(bytes: Uint8Array, chunk: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const end = Math.min(offset + chunk, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

async function encode(plain: Uint8Array, chunk: number, options: Lz4EncoderOptionsType = {}) {
  const encoder = createLz4Encoder(chunks(plain, chunk), options);
  const wire = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
  return { wire, result: await encoder.finished };
}

function readBlockExtents(wire: Uint8Array) {
  const view = new DataView(wire.buffer, wire.byteOffset, wire.byteLength);
  const flags = view.getUint8(4);
  const lengths: { size: number; stored: boolean }[] = [];
  let at = flags & 8 ? 15 : 7;
  while (true) {
    const word = view.getUint32(at, true);
    at += 4;
    if (word === 0) break;
    const size = word & 0x7fff_ffff;
    lengths.push({ size, stored: Boolean(word & 0x8000_0000) });
    at += size + (flags & 16 ? 4 : 0);
  }
  expect(wire.length - at).toBe(flags & 4 ? 4 : 0);
  return lengths;
}

describe("modern LZ4 frame writing", () => {
  it("writes compressed matches and stored data with deterministic blocks across producer splits", async () => {
    const repeated = decodeBase64(corpus.frames.overlap.body);
    const random = decodeBase64(corpus.frames.raw.body);
    const large = new Uint8Array(2 * 65536 + random.length);
    large.set(repeated.subarray(0, 65536), 0);
    // Use a reproducible byte stream without a short repeating pattern for the second full block.
    let state = 0xa3fc078d;
    for (let i = 65536; i < 2 * 65536; i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      large[i] = state;
    }
    large.set(random, 2 * 65536);
    const options = { contentSize: large.length };
    const reference = await encode(large, 1225, options);
    for (const split of [79, 65536]) {
      const encoded = await encode(large, split, { ...options, outputChunkBytes: 113 });
      expectBytes(encoded.wire, reference.wire, "same frame bytes under changed framing of producer chunks");
    }
    expect(readBlockExtents(reference.wire)).toEqual([
      { size: expect.any(Number), stored: false },
      { size: 65536, stored: true },
      { size: random.length, stored: true },
    ]);
    const decoder = createLz4Decoder(chunks(reference.wire, 317));
    expectBytes(new Uint8Array(await new Response(decoder.stream).arrayBuffer()), large);
    expect(await decoder.finished).toMatchObject({ integrity: "checksum-verified", verifiedBlocks: 3 });
    expect(reference.result).toMatchObject({
      status: "complete",
      compressedBlocks: 1,
      storedBlocks: 2,
      work: { sourceBytes: large.length, decodedBytes: large.length, outputBytes: reference.wire.length },
    });
  });

  it("writes all declared block sizes, optional checksums and empty frames", async () => {
    for (const [index, blockBytes] of ([65536, 262144, 1048576, 4194304] as const).entries()) {
      const plain = new Uint8Array(blockBytes + 19).fill(109);
      const options = { blockBytes, blockChecksum: index % 2 === 0, contentChecksum: index < 2 };
      const { wire } = await encode(plain, 65536, options);
      expect(wire[4]).toBe(0x60 | (options.blockChecksum ? 16 : 0) | (options.contentChecksum ? 4 : 0));
      expect(wire[5]).toBe((4 + index) << 4);
      expect(readBlockExtents(wire).map(({ stored }) => stored)).toEqual([false, false]);
      const decoder = createLz4Decoder(chunks(wire, 79));
      expectBytes(new Uint8Array(await new Response(decoder.stream).arrayBuffer()), plain);
      expect(await decoder.finished).toMatchObject({ blocks: 2, verifiedBlocks: options.blockChecksum ? 2 : 0 });
    }
    const { wire } = await encode(new Uint8Array(), 1, { contentSize: 0, maxBlocks: 0 });
    const decoder = createLz4Decoder(chunks(wire, 1));
    expect((await new Response(decoder.stream).arrayBuffer()).byteLength).toBe(0);
    expect(await decoder.finished).toMatchObject({ blocks: 0, header: { contentSize: 0 } });
  });

  it("supports short literals and an explicit stored strategy", async () => {
    for (const length of [1, 4, 5, 11, 12, 13, 19, 274, 529]) {
      const plain = new Uint8Array(length).fill(34);
      for (const strategy of ["fast", "stored"] as const) {
        const { wire } = await encode(plain, 1, { strategy });
        const extent = readBlockExtents(wire)[0]!;
        if (length < 13 || strategy === "stored") expect(extent).toEqual({ size: length, stored: true });
        else expect(extent.size).toBeLessThan(length);
        const decoder = createLz4Decoder(chunks(wire, 1));
        expectBytes(new Uint8Array(await new Response(decoder.stream).arrayBuffer()), plain);
        expect((await decoder.finished).integrity).toBe("checksum-verified");
      }
    }
  });

  it("rejects inconsistent content sizes and cumulative budgets without publishing a refused packet", async () => {
    const plain = Uint8Array.of(0x61, 0x62);
    for (
      const [options, code] of [
        [{ contentSize: 3 }, "invalid-archive"],
        [{ contentSize: 1 }, "invalid-archive"],
        [{ maxBlocks: 0 }, "budget-exceeded"],
        [{ maxOutputBytes: 16 }, "budget-exceeded"],
        [{ ledger: createFormatLedger({ maxDecodedBytes: 1 }) }, "budget-exceeded"],
        [{ maxSourceBytes: 1 }, "budget-exceeded"],
        [{ maxInputChunkBytes: 1 }, "budget-exceeded"],
        [{ maxRequests: 1 }, "budget-exceeded"],
      ] as const
    ) {
      const source = chunks(plain, 2);
      const encoder = createLz4Encoder(source, options);
      const reader = encoder.stream.getReader();
      try {
        expect((await reader.read()).value?.length).toBe("contentSize" in options ? 15 : 7);
        await expect(reader.read()).rejects.toMatchObject({ code });
        await expect(encoder.finished).rejects.toMatchObject({ code });
        expect(source.locked).toBe(false);
      } finally {
        reader.releaseLock();
      }
    }
  });

  it("waits for demand and cancels a pending producer read only once", async () => {
    for (const abort of [false, true]) {
      const signal = new AbortController();
      const waiting = Promise.withResolvers<void>();
      let pulls = 0, cancels = 0;
      const source = new ReadableStream<Uint8Array>({
        pull() {
          pulls++;
          waiting.resolve();
        },
        cancel() {
          cancels++;
        },
      }, { highWaterMark: 0 });
      const encoder = createLz4Encoder(source, { signal: signal.signal });
      const reader = encoder.stream.getReader();
      expect(source.locked).toBe(false);
      try {
        expect((await reader.read()).value?.length).toBe(7);
        expect(pulls).toBe(0);
        const pending = reader.read();
        void pending.catch(() => {});
        await waiting.promise;
        const cause = new Error("writer stopped");
        if (abort) {
          signal.abort(cause);
          await expect(pending).rejects.toBe(cause);
          await expect(encoder.finished).rejects.toBe(cause);
        } else {
          await reader.cancel(cause);
          expect((await pending).done).toBe(true);
          expect(await encoder.finished).toMatchObject({ status: "cancelled", compressedBlocks: 0, storedBlocks: 0 });
        }
        expect(cancels).toBe(1);
        expect(source.locked).toBe(false);
      } finally {
        reader.releaseLock();
      }
    }
  });
});
