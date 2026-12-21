import { describe, it } from "node:test";
import { constants, gzipSync } from "node:zlib";
import { expect } from "@std/expect";
import { decodeBase64 } from "@std/encoding/base64";
import { scanCompressedTar } from "#src/archive/tar/compress.ts";
import { decompressDeflate } from "#src/codec/inflate.ts";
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
