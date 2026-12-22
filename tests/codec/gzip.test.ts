import { describe, it } from "node:test";
import { constants, deflateRawSync, deflateSync, gunzipSync, gzipSync } from "node:zlib";
import { expect } from "@std/expect";
import { decodeBase64 } from "@std/encoding/base64";
import { scanCompressedTar } from "#src/archive/tar/compress.ts";
import { decompressDeflate, decompressGzipMember } from "#src/codec/inflate.ts";
import { decompressStream } from "#src/codec/native.ts";
import { createFormatLedger } from "#src/format/budget.ts";
import fixtures from "#tests/fixtures/compression/independent.json" with { type: "json" };
import tarFixtures from "#tests/fixtures/tar/independent.json" with { type: "json" };

const decompressGzip = (
  input: ReadableStream<Uint8Array>,
  options: Parameters<typeof decompressDeflate>[2],
) => decompressDeflate(input, "gzip", options);

function stream(bytes: Uint8Array, chunkBytes: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const end = Math.min(offset + chunkBytes, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

async function collect(source: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(source).arrayBuffer());
}

describe("portable gzip stream", () => {
  it("reads independent stored, fixed and dynamic blocks beyond the buffered DEFLATE extent", async () => {
    const expected = new Uint8Array(135001);
    for (let i = 0; i < expected.length; i++) expected[i] = ((i % 29003) * 23) % 251;
    for (
      const [options, block] of [[{ level: 0 }, 0], [{ strategy: constants.Z_FIXED }, 1], [{ level: 9 }, 2]] as const
    ) {
      const packed = new Uint8Array(gzipSync(expected, options));
      expect((packed[10]! >>> 1) & 3).toBe(block);
      const source = stream(packed, 301);
      const ledger = createFormatLedger();
      const decoded = await collect(decompressGzip(source, {
        inputChunkBytes: 11,
        outputChunkBytes: 521,
        ledger,
      }));
      expect(decoded).toEqual(expected);
      expect(ledger.inspect()).toMatchObject({
        sourceBytes: packed.length,
        decodedBytes: expected.length,
        outputBytes: expected.length,
      });
      expect(source.locked).toBe(false);
    }
  });

  it("validates independent optional headers, exact consumption, and both footer fields", async () => {
    const packed = decodeBase64(fixtures.gzipHeaders.bytes);
    expect(await collect(decompressGzip(stream(packed, 1), { outputChunkBytes: 3 }))).toEqual(
      decodeBase64(fixtures.payload),
    );
    const empty = decodeBase64(fixtures.formats.gzip.empty);
    expect(await collect(decompressGzip(stream(empty, 1), {}))).toEqual(new Uint8Array());
    for (const offset of [3, fixtures.gzipHeaders.fhcrcOffset, packed.length - 8, packed.length - 4]) {
      const corrupt = packed.slice();
      corrupt[offset] = corrupt[offset]! ^ (offset === 3 ? 128 : 1);
      await expect(collect(decompressGzip(stream(corrupt, 7), {}))).rejects.toThrow();
    }
    for (
      const bad of [
        packed.subarray(0, 2),
        packed.subarray(0, fixtures.gzipHeaders.fhcrcOffset - 1),
        packed.subarray(0, packed.length - 9),
        packed.subarray(0, packed.length - 1),
        new Uint8Array([...packed, 0]),
        new Uint8Array([...packed, ...empty]),
        new Uint8Array([...empty, ...packed]),
      ]
    ) {
      await expect(collect(decompressGzip(stream(bad, 5), {}))).rejects.toThrow();
    }
  });

  it("reads consecutive members across producer boundaries under one work budget", async () => {
    const first = decodeBase64(fixtures.gzipHeaders.bytes);
    const empty = decodeBase64(fixtures.formats.gzip.empty);
    const last = new Uint8Array(gzipSync(Uint8Array.from({ length: 808 }, (_, at) => at % 251)));
    const packed = new Uint8Array([...first, ...empty, ...last, ...empty]);
    const expected = new Uint8Array(gunzipSync(packed));
    for (const width of [1, first.length, packed.length]) {
      const source = stream(packed, width);
      const ledger = createFormatLedger();
      expect(
        await collect(decompressStream(source, "gzip", {
          concatenatedGzip: true,
          inputChunkBytes: 3,
          outputChunkBytes: 19,
          maxSourceBytes: packed.length,
          maxDecodedBytes: expected.length,
          maxOutputBytes: expected.length,
          ledger,
        })),
      ).toEqual(expected);
      expect(ledger.inspect()).toMatchObject({
        sourceBytes: packed.length,
        decodedBytes: expected.length,
        outputBytes: expected.length,
      });
      expect(source.locked).toBe(false);
    }
    const capped = stream(packed, packed.length);
    await expect(collect(decompressStream(capped, "gzip", {
      concatenatedGzip: true,
      maxDecodedBytes: expected.length - 1,
    }))).rejects.toMatchObject({ code: "budget-exceeded" });
    expect(capped.locked).toBe(false);

    let consumed: number | undefined;
    const member = decompressGzipMember(stream(packed, packed.length), { concatenatedGzip: true }, (bytes) => {
      consumed = bytes;
    });
    expect(await collect(member)).toEqual(decodeBase64(fixtures.payload));
    expect(consumed).toBe(first.length);
  });

  it("applies a single block limit across empty gzip members and split headers", async () => {
    const empty = decodeBase64(fixtures.formats.gzip.empty);
    const last = gzipSync("tail");
    const packed = new Uint8Array([...empty, ...empty, ...last]);
    const options = { concatenatedGzip: true, inputChunkBytes: 1 };
    for (const chunkBytes of [1, packed.length]) {
      const capped = stream(packed, chunkBytes);
      await expect(collect(decompressStream(capped, "gzip", { ...options, maxBlocks: 2 })))
        .rejects.toMatchObject({ code: "budget-exceeded" });
      expect(capped.locked).toBe(false);
      const decoded = await collect(decompressStream(stream(packed, chunkBytes), "gzip", {
        ...options,
        maxBlocks: 3,
      }));
      expect(decoded).toEqual(new TextEncoder().encode("tail"));
    }
    await expect(collect(decompressStream(stream(last, last.length), "gzip", { maxBlocks: 0 })))
      .rejects.toMatchObject({ code: "budget-exceeded" });
    for (const maxBlocks of [-1, 1.5, 1_048_577]) {
      const source = stream(packed, packed.length);
      expect(() => decompressStream(source, "gzip", { maxBlocks })).toThrow(RangeError);
      expect(source.locked).toBe(false);
    }
  });

  it("enforces an explicit block limit with raw or zlib framing", async () => {
    const plaintext = new TextEncoder().encode("one block");
    for (const [format, pack] of [["deflate-raw", deflateRawSync], ["deflate", deflateSync]] as const) {
      const packed = pack(plaintext);
      await expect(collect(decompressStream(stream(packed, 1), format, { maxBlocks: 0 })))
        .rejects.toMatchObject({ code: "budget-exceeded" });
      expect(await collect(decompressStream(stream(packed, 1), format, { maxBlocks: 1 }))).toEqual(plaintext);
    }
  });

  it("keeps the portable gzip path for earlier addons or budgets beyond the foreign counter width", async () => {
    const packed = decodeBase64(fixtures.gzipHeaders.bytes);
    const expected = decodeBase64(fixtures.payload);
    const older = {
      backend: "node",
      createDeflateDecoder() {
        throw new Error("This addon can only open a single gzip member.");
      },
    } as const;
    const current = {
      ...older,
      createGzipMembersDecoder() {
        throw new Error("The requested byte limits cannot fit this addon.");
      },
    };
    expect(
      await collect(decompressStream(stream(packed, 23), "gzip", {
        native: older,
        concatenatedGzip: true,
      })),
    ).toEqual(expected);
    expect(
      await collect(decompressStream(stream(packed, 23), "gzip", {
        native: current,
        concatenatedGzip: true,
        maxSourceBytes: 0x1_0000_0000,
      })),
    ).toEqual(expected);
  });

  it("refuses a corrupt later trailer, a truncated member, or bytes between members", async () => {
    const member = decodeBase64(fixtures.gzipHeaders.bytes);
    const corrupt = member.slice();
    corrupt[corrupt.length - 8] = corrupt[corrupt.length - 8]! ^ 1;
    for (
      const [tail, code] of [
        [corrupt, "checksum-mismatch"],
        [member.subarray(0, -1), "invalid-archive"],
        [new Uint8Array([0, ...member]), "invalid-archive"],
      ] as const
    ) {
      const source = stream(new Uint8Array([...member, ...tail]), member.length);
      await expect(collect(decompressStream(source, "gzip", { concatenatedGzip: true }))).rejects.toMatchObject({
        code,
      });
      expect(source.locked).toBe(false);
    }
  });

  it("rejects a DEFLATE match into the previous member's history", async () => {
    const member = gzipSync("abcd".repeat(64));
    // Python zlib emitted this raw block with the same plaintext as a preset dictionary.
    // The initial match requires history and Python rejects the block without that dictionary.
    const dependent = [0x1b, 0xe9, 0x18, 0x00];
    const packed = new Uint8Array([...member, ...member.subarray(0, 10), ...dependent, ...member.subarray(-8)]);
    await expect(collect(decompressStream(stream(packed, 37), "gzip", { concatenatedGzip: true })))
      .rejects.toMatchObject({ code: "invalid-archive" });
  });

  it("can abort while waiting for another member after validating an empty one", async () => {
    const empty = decodeBase64(fixtures.formats.gzip.empty);
    const waiting = Promise.withResolvers<void>();
    const abort = new AbortController();
    const reason = new Error("stop after member");
    let sent = false;
    let cancelled: unknown;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) {
          waiting.resolve();
          return;
        }
        sent = true;
        controller.enqueue(empty);
      },
      cancel(value) {
        cancelled = value;
      },
    }, { highWaterMark: 0 });
    const reader = decompressStream(source, "gzip", { concatenatedGzip: true, signal: abort.signal }).getReader();
    const result = expect(reader.read()).rejects.toBe(reason);
    await waiting.promise;
    abort.abort(reason);
    await result;
    expect(source.locked).toBe(false);
    expect(cancelled).toBe(reason);
  });

  it("bounds acquired and decoded work and retires a failed or cancelled producer", async () => {
    const packed = decodeBase64(fixtures.formats.gzip.bytes);
    for (
      const options of [
        { maxSourceBytes: 10 },
        { maxChunkBytes: 8 },
        { maxRequests: 1 },
        { maxDecodedBytes: 16 },
        { maxOutputBytes: 16 },
      ]
    ) {
      const source = stream(packed, 11);
      await expect(collect(decompressGzip(source, options))).rejects.toMatchObject({ code: "budget-exceeded" });
      expect(source.locked).toBe(false);
    }
    let cancelled: unknown;
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(packed);
      },
      cancel(reason) {
        cancelled = reason;
      },
    }, { highWaterMark: 0 });
    const joined = decompressGzip(source, { outputChunkBytes: 8 }).getReader();
    expect(pulls).toBe(0);
    const first = await joined.read();
    expect(first.value?.length).toBe(8);
    expect(pulls).toBe(1);
    const stop = new Error("consumer stopped");
    await joined.cancel(stop);
    expect(cancelled).toBe(stop);
    expect(source.locked).toBe(false);
  });

  it("aborts a pending input read and preserves the caller's reason", async () => {
    let notify: () => void;
    const waiting = new Promise<void>((resolve) => {
      notify = resolve;
    });
    let cancelled: unknown;
    const source = new ReadableStream<Uint8Array>({
      pull() {
        notify();
      },
      cancel(reason) {
        cancelled = reason;
      },
    }, { highWaterMark: 0 });
    const abort = new AbortController();
    const reader = decompressGzip(source, { signal: abort.signal }).getReader();
    const pending = reader.read();
    await waiting;
    const stop = new Error("abort while waiting");
    abort.abort(stop);
    await expect(pending).rejects.toBe(stop);
    expect(source.locked).toBe(false);
    expect(cancelled).toBe(stop);
  });

  it("scans a gzip TAR through the public reader and drains the footer after the TAR end", async () => {
    const archive = decodeBase64(tarFixtures.pax.archive);
    const packed = new Uint8Array(gzipSync(archive));
    const complete = await scanCompressedTar(stream(packed, 19), "gzip", () => {});
    expect(complete.compression).toMatchObject({ complete: true, integrity: "gzip-crc32" });
    packed[packed.length - 8] = packed[packed.length - 8]! ^ 1;
    await expect(scanCompressedTar(stream(packed, 19), "gzip", () => {})).rejects.toThrow();
    const prefix = await scanCompressedTar(stream(packed, 19), "gzip", () => false);
    expect(prefix.compression).toMatchObject({ complete: false, integrity: "pending" });
  });
});
