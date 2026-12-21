import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { expect } from "@std/expect";
import { compressStream } from "#src/codec/native.ts";
import type { CompressionOptionsType } from "#src/codec/native.ts";
import { createCompressedTar, scanCompressedTar } from "#src/archive/tar/compress.ts";
import { createTarStream } from "#src/archive/tar/stream.ts";
import { createFormatLedger } from "#src/format/budget.ts";

const consumers = { gzip: gunzipSync, deflate: inflateSync, "deflate-raw": inflateRawSync };
const fixtures =
  (await readFile(new URL("../../crates/core/tests/fixtures/deflate/write.tsv", import.meta.url), "utf8"))
    .trim().split("\n").map((row) => {
      const [format, length, digest] = row.split("\t");
      return { format, length: Number(length), digest };
    });

function input(bytes: Uint8Array, quantum: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(output) {
      if (offset === bytes.length) return output.close();
      const end = Math.min(offset + quantum, bytes.length);
      output.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

/** Force selection only during construction. The restricted runner already removes the API. */
function withoutCompression<T>(build: () => T): T {
  const host = Object.getOwnPropertyDescriptor(globalThis, "CompressionStream");
  if (typeof globalThis.CompressionStream !== "function") return build();
  Object.defineProperty(globalThis, "CompressionStream", { value: undefined });
  try {
    return build();
  } finally {
    if (host) Object.defineProperty(globalThis, "CompressionStream", host);
    else Reflect.deleteProperty(globalThis, "CompressionStream");
  }
}

function encode(
  source: ReadableStream<Uint8Array>,
  format: keyof typeof consumers,
  options?: CompressionOptionsType,
): ReadableStream<Uint8Array> {
  return withoutCompression(() => compressStream(source, format, options));
}

async function collect(source: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(source).arrayBuffer());
}

describe("portable DEFLATE encoding", () => {
  for (const format of ["gzip", "deflate", "deflate-raw"] as const) {
    it(`writes deterministic ${format} consumable by zlib across stored block boundaries`, async () => {
      const wrapper = format === "deflate-raw" ? "raw" : format === "deflate" ? "zlib" : format;
      const samples = fixtures.filter((fixture) => fixture.format === wrapper);
      expect(samples).toHaveLength(8);
      for (const { length, digest } of samples) {
        const bytes = Uint8Array.from({ length }, (_, at) => (at * 73 + Math.floor(at / 17)) % 251);
        const ledger = createFormatLedger();
        const source = input(bytes, 613);
        const output = await collect(encode(source, format, { ledger, inputChunkBytes: 127 }));
        expect(createHash("sha256").update(output).digest("hex")).toBe(digest);
        expect(new Uint8Array(consumers[format](output, { maxOutputLength: Math.max(1, length) }))).toEqual(bytes);
        expect(output).toEqual(await collect(encode(input(bytes, 65536), format, { inputChunkBytes: 65536 })));
        expect(ledger.inspect()).toMatchObject({
          sourceBytes: length,
          decodedBytes: length,
          outputBytes: output.length,
        });
        expect(source.locked).toBe(false);
      }
    });
  }

  it("writes a gzip TAR and drains the portable reader through its footer", async () => {
    const bytes = Uint8Array.from({ length: 40000 }, (_, at) => at % 251);
    const entries = () => [{ name: "files/payload.bin", size: bytes.length, body: input(bytes, 913) }];
    const packed = await collect(withoutCompression(() => createCompressedTar(entries(), "gzip")));
    expect(new Uint8Array(gunzipSync(packed, { maxOutputLength: 65536 }))).toEqual(
      await collect(createTarStream(entries())),
    );

    const names: string[] = [];
    const scan = await scanCompressedTar(input(packed, 511), "gzip", async (entry, body) => {
      names.push(entry.name);
      expect(await collect(ReadableStream.from(body))).toEqual(bytes);
    });
    expect(names).toEqual(["files/payload.bin"]);
    expect(scan).toMatchObject({ complete: true, compression: { complete: true, integrity: "gzip-crc32" } });
  });

  it("rejects excess work and releases the source before surfacing the failure", async () => {
    for (
      const limits of [
        { maxChunkBytes: 16 },
        { maxRequests: 1 },
        { maxSourceBytes: 64 },
        { maxDecodedBytes: 64 },
        { maxOutputBytes: 64 },
        { maxCodecChunkBytes: 64 },
      ]
    ) {
      const source = input(new Uint8Array(200), 100);
      await expect(collect(encode(source, "deflate-raw", limits))).rejects.toMatchObject({ code: "budget-exceeded" });
      expect(source.locked).toBe(false);
    }
  });

  it("delivers bounded views and cancels an unfinished producer with the consumer's reason", async () => {
    let pulls = 0;
    let cancelled: unknown;
    const source = new ReadableStream<Uint8Array>({
      pull(output) {
        pulls++;
        output.enqueue(new Uint8Array(16384));
      },
      cancel(reason) {
        cancelled = reason;
      },
    }, { highWaterMark: 0 });

    const output = encode(source, "deflate-raw", { outputChunkBytes: 17 }).getReader();
    expect(pulls).toBe(0);
    expect((await output.read()).value?.length).toBe(17);
    expect(pulls).toBe(1);
    const reason = new Error("Stop writing.");
    await output.cancel(reason);
    expect(cancelled).toBe(reason);
    expect(source.locked).toBe(false);
  });

  it("propagates a producer rejection with no final block", async () => {
    const reason = new Error("Input failed.");
    const source = new ReadableStream<Uint8Array>({
      pull(output) {
        output.error(reason);
      },
    }, { highWaterMark: 0 });

    await expect(collect(encode(source, "gzip"))).rejects.toBe(reason);
    expect(source.locked).toBe(false);
  });
});
