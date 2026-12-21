import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { gunzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { expect } from "@std/expect";
import { DeflateBits, Inflate } from "#src/codec/deflate.ts";
import { compressStream } from "#src/codec/native.ts";
import { encodeDeflateParallel } from "@okikio/opfs/codec/parallel";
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

describe("incremental parallel DEFLATE without Workers", () => {
  for (const format of ["gzip", "deflate", "deflate-raw"] as const) {
    it(`preserves fixed ${format} across wave boundaries and enforces the wire budget`, async () => {
      for (const size of [0, 128 * 1024, 256 * 1024 + 1]) {
        const bytes = Uint8Array.from({ length: size }, (_, at) => (at * 51 + (at >>> 8)) % 251);
        const expected = await collect(encode(input(bytes, 523), format, { portableCompression: "fixed" }));
        const source = input(bytes, 17111);
        const options = { parallelDeflate: {}, outputChunkBytes: 1801, maxOutputBytes: expected.length };
        const wire = await collect(encode(source, format, options));
        expect(wire).toEqual(expected);
        expect(new Uint8Array(consumers[format](wire))).toEqual(bytes);
        expect(source.locked).toBe(false);

        const over = input(bytes, 19031);
        await expect(collect(encode(over, format, { ...options, maxOutputBytes: expected.length - 1 })))
          .rejects.toMatchObject({ code: "budget-exceeded" });
        expect(over.locked).toBe(false);
      }
    });
  }
});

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
        const output = await collect(
          encode(source, format, { ledger, inputChunkBytes: 127, portableCompression: "stored" }),
        );
        expect(createHash("sha256").update(output).digest("hex")).toBe(digest);
        expect(new Uint8Array(consumers[format](output, { maxOutputLength: Math.max(1, length) }))).toEqual(bytes);
        expect(output).toEqual(
          await collect(encode(input(bytes, 65536), format, {
            inputChunkBytes: 65536,
            portableCompression: "stored",
          })),
        );
        expect(ledger.inspect()).toMatchObject({
          sourceBytes: length,
          decodedBytes: length,
          outputBytes: output.length,
        });
        expect(source.locked).toBe(false);
      }
    });
  }

  it("uses fixed matches and keeps the result independent of producer and codec chunking", async () => {
    for (const format of ["gzip", "deflate", "deflate-raw"] as const) {
      for (const length of [0, 1, 3, 258, 259, 16383, 16384, 16385, 40123]) {
        const expected = Uint8Array.from({ length }, (_, at) => "opfs native typescript ".charCodeAt(at % 23));
        const packed = await collect(encode(input(expected, 173), format, { inputChunkBytes: 251 }));
        const forced = await collect(compressStream(input(expected, 8000), format, {
          portableCompression: "fixed",
          inputChunkBytes: 32768,
        }));
        expect(forced).toEqual(packed);
        expect(new Uint8Array(consumers[format](packed, { maxOutputLength: Math.max(1, length) }))).toEqual(expected);
        if (length >= 258) expect(packed.length).toBeLessThan(length / 2);
      }
    }
  });

  it("keeps the chosen wire strategy when the supplied backend lacks it", async () => {
    const bytes = new Uint8Array(16384).fill(65);
    const portableFixed = await collect(compressStream(input(bytes, 1025), "gzip", { portableCompression: "fixed" }));
    const fallback = await collect(compressStream(input(bytes, 1025), "gzip", {
      compressionStrategy: "fixed",
      native: {
        backend: "wasm",
        createDeflateEncoder() {
          throw new Error("The stored writer must not receive a fixed request.");
        },
      },
    }));
    expect(fallback).toEqual(portableFixed);

    const portableStored = await collect(compressStream(input(bytes, 1025), "gzip", {
      compressionStrategy: "fixed",
      portableCompression: "stored",
      native: {
        backend: "wasm",
        createFixedDeflateEncoder() {
          throw new Error("The explicit portable strategy takes precedence.");
        },
      },
    }));
    expect(portableStored.length).toBe(bytes.length + 28);
    expect(new Uint8Array(gunzipSync(portableStored))).toEqual(bytes);
  });

  it("joins unaligned fixed and stored blocks in both directions", async () => {
    const block = 16384;
    const expected = new Uint8Array(3 * block + 61);
    let random = 0x13579bdf;
    for (let index = block; index < 2 * block; index++) {
      random ^= random << 13;
      random ^= random >>> 17;
      random ^= random << 5;
      expected[index] = random & 255;
    }
    for (let index = 2 * block; index < expected.length; index++) expected[index] = index % 7;
    const output = await collect(encode(input(expected, 16383), "deflate-raw"));
    const positions: number[] = [];
    const kinds: number[] = [];
    const bits = new DeflateBits(output);
    const reader = new Inflate(bits, {
      admitBlock() {
        const pos = bits.position;
        bits.read(1);
        kinds.push(bits.read(2));
        positions.push(pos % 8);
        bits.position = pos;
      },
    });
    const decoded = new Uint8Array(expected.length);
    expect(reader.fill(decoded)).toBe(decoded.length);
    expect(reader.done).toBe(true);
    expect(bits.position / 8).toBe(output.length);
    expect(kinds).toEqual([1, 0, 1, 1]);
    expect(positions[1]).toBe(6);
    expect(decoded).toEqual(expected);
    expect(new Uint8Array(inflateRawSync(output))).toEqual(expected);
  });

  it("bounds mixed output by the stored stream for long-distance, random and final stored input", async () => {
    let random = 1103515245;
    const randomByte = () => {
      random ^= random << 13;
      random ^= random >>> 17;
      random ^= random << 5;
      return random & 255;
    };
    for (const period of [1, 2, 3, 7, 31, 129, 513, 4093, 8193]) {
      const pattern = Uint8Array.from({ length: period }, randomByte);
      const plain = Uint8Array.from({ length: 24575 }, (_, at) => at < 16384 ? pattern[at % period]! : randomByte());
      const compact = await collect(compressStream(input(plain, 4093), "deflate-raw", {
        portableCompression: "fixed",
      }));
      const stored = await collect(compressStream(input(plain, 8192), "deflate-raw", {
        portableCompression: "stored",
      }));
      expect(compact.length).toBeLessThanOrEqual(stored.length);
      expect(new Uint8Array(inflateRawSync(compact))).toEqual(plain);
    }
  });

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
      const source = input(Uint8Array.from({ length: 200 }, (_, at) => at), 100);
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

it("buffers a fixed wire without a Worker, SharedArrayBuffer or host codec", async () => {
  const length = 2 * 8 * 16384 + 11;
  const original = Uint8Array.from({ length }, (_, index) => index % 251);
  const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  for (const format of ["gzip", "deflate", "deflate-raw"] as const) {
    const input = original.slice();
    const encoded = encodeDeflateParallel(input, format);
    input.fill(0);
    const wire = await encoded;
    expect(digest(consumers[format](wire, { maxOutputLength: length }))).toBe(digest(original));
    expect(digest(await encodeDeflateParallel(original, format, { maxOutputBytes: wire.length }))).toBe(digest(wire));
    await expect(encodeDeflateParallel(original, format, { maxOutputBytes: wire.length - 1 })).rejects.toThrow(
      "admitted",
    );
  }
});
