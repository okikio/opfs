import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { constants, deflateRawSync, deflateSync, inflateRawSync, inflateSync } from "node:zlib";
import { expect } from "@std/expect";
import { encodeDeflateParallel } from "#src/codec/parallel.ts";
import { compressStream, decompressStream } from "#src/codec/native.ts";
import { zlibDictionaries, zlibDictionaryWrites } from "#tests/harness/zlib-dictionary.ts";
import { decompressDeflate } from "#src/codec/inflate.ts";
import { scanCompressedTar } from "#src/archive/tar/compress.ts";
import { decodeBase64 } from "@std/encoding/base64";
import fixture from "#tests/fixtures/tar/independent.json" with { type: "json" };

function source(bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const end = Math.min(offset + chunkSize, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

async function decode(bytes: Uint8Array, format: "deflate" | "deflate-raw", chunkSize: number): Promise<Uint8Array> {
  const body = decompressDeflate(source(bytes, chunkSize), format, {
    outputChunkBytes: 1021,
    maxRequests: Math.ceil(bytes.length / chunkSize) + 1,
  });
  return new Uint8Array(await new Response(body).arrayBuffer());
}

describe("portable zlib and raw DEFLATE streams", () => {
  const text = new TextEncoder().encode("zlib output ".repeat(45));

  for (const [format, compress] of [["deflate", deflateSync], ["deflate-raw", deflateRawSync]] as const) {
    it(`decodes independent stored, fixed and dynamic blocks with ${format} framing`, async () => {
      const mixed = Uint8Array.from({ length: 69013 }, (_, index) => index % 17 === 0 ? index % 251 : index % 83);
      for (
        const [bytes, options] of [
          [text, { level: 0 }],
          [text, { strategy: constants.Z_FIXED }],
          [mixed, { level: 9 }],
          [new Uint8Array(), {}],
        ] as const
      ) {
        expect(await decode(compress(bytes, options), format, 1)).toEqual(bytes);
      }
    });

    it(`rejects truncation and trailing bytes for ${format} and checks TAR scans`, async () => {
      const packed = compress(text);
      await expect(decode(packed.subarray(0, -1), format, 1)).rejects.toThrow();
      await expect(decode(Uint8Array.of(...packed, 0), format, packed.length)).rejects.toThrow("Data follows");
      const tar = compress(decodeBase64(fixture.pax.archive));
      const result = await scanCompressedTar(source(tar, 13), format, () => {});
      expect(result.compression).toMatchObject({
        complete: true,
        integrity: format === "deflate" ? "zlib-adler32" : "none",
      });
    });
  }

  it("rejects invalid header checks, absent preset dictionaries and incorrect Adler-32", async () => {
    const packed = new Uint8Array(deflateSync(text));
    const header = packed.slice();
    header[1] = header[1]! ^ 1;
    await expect(decode(header, "deflate", 1)).rejects.toThrow("Invalid zlib header");
    const trailer = packed.slice();
    trailer[trailer.length - 1] = trailer[trailer.length - 1]! ^ 1;
    await expect(decode(trailer, "deflate", 7)).rejects.toMatchObject({ code: "checksum-mismatch" });

    // Node zlib encoded "hi" with a 512-byte window and a preset dictionary, respectively.
    const narrow = Uint8Array.of(24, 149, 203, 200, 4, 0, 1, 59, 0, 210);
    const dictionary = Uint8Array.of(120, 187, 1, 59, 0, 210, 203, 200, 4, 0, 1, 59, 0, 210);
    expect(await decode(narrow, "deflate", 1)).toEqual(Uint8Array.of(104, 105));
    await expect(decode(dictionary, "deflate", 1)).rejects.toMatchObject({ code: "unsupported-profile" });
  });

  it("checks the full preset identifier before seeding only the declared history window", async () => {
    for (
      const { dictionary, expected, wire } of zlibDictionaries(
        await readFile(
          new URL("zlib-dictionary.tsv", new URL("../../crates/core/tests/fixtures/deflate/", import.meta.url)),
          "utf8",
        ),
      )
    ) {
      for (const width of [1, 5, wire.length]) {
        const producer = source(wire, width);
        const supplied = dictionary.slice();
        const output = decompressStream(producer, "deflate", {
          zlibDictionary: supplied,
          inputChunkBytes: 3,
          outputChunkBytes: 19,
          maxOutputBytes: expected.length,
        });
        // Both the identifier and the retained history are fixed before taking a source pull.
        supplied.fill(0);
        expect(new Uint8Array(await new Response(output).arrayBuffer())).toEqual(expected);
        expect(producer.locked).toBe(false);
      }

      const read = (packed: Uint8Array, preset: Uint8Array, limit = expected.length) => {
        const producer = source(packed, 1);
        return new Response(decompressStream(producer, "deflate", {
          zlibDictionary: preset,
          maxOutputBytes: limit,
        })).arrayBuffer().finally(() => expect(producer.locked).toBe(false));
      };
      const wrong = dictionary.slice();
      wrong[0] = wrong[0]! ^ 1;
      await expect(read(wire, wrong)).rejects.toMatchObject({ code: "checksum-mismatch" });
      await expect(read(wire, dictionary, expected.length - 1)).rejects.toMatchObject({ code: "budget-exceeded" });
      await expect(read(wire.subarray(0, 5), dictionary)).rejects.toMatchObject({ code: "invalid-archive" });
      await expect(read(Uint8Array.of(...wire, 0), dictionary)).rejects.toMatchObject({ code: "invalid-archive" });
    }
  });

  it("writes deterministic fixed zlib blocks using the preset dictionary", async () => {
    const vectors = zlibDictionaryWrites(
      await readFile(
        new URL("../../crates/core/tests/fixtures/deflate/zlib-dictionary-write.tsv", import.meta.url),
        "utf8",
      ),
    );
    for (const { dictionary, plain, wire } of vectors) {
      for (const chunk of [3, 643, 16384]) {
        const scratch = dictionary.slice();
        const result = compressStream(source(plain, chunk), "deflate", {
          zlibDictionary: scratch,
          maxOutputBytes: wire.length,
          outputChunkBytes: 3,
          maxRequests: Math.ceil(plain.length / chunk) + 1,
        });
        scratch[0] = scratch[0]! ^ 1;
        expect(new Uint8Array(await new Response(result).arrayBuffer())).toEqual(wire);
      }
      expect(new Uint8Array(inflateSync(wire, { dictionary }))).toEqual(plain);
      if (plain.length) expect(() => inflateRawSync(wire.subarray(6, -4))).toThrow();
      const limited = compressStream(source(plain, 8192), "deflate", {
        zlibDictionary: dictionary,
        maxOutputBytes: wire.length - 1,
      });
      await expect(new Response(limited).arrayBuffer()).rejects.toMatchObject({ code: "budget-exceeded" });
    }
  });

  it("writes ordinary zlib for an empty preset dictionary", async () => {
    const plain = Uint8Array.of(1, 2, 3);
    const result = compressStream(source(plain, 1), "deflate", { zlibDictionary: new Uint8Array() });
    const wire = new Uint8Array(await new Response(result).arrayBuffer());
    expect(wire[1]! & 32).toBe(0);
    expect(new Uint8Array(inflateSync(wire))).toEqual(plain);
  });

  it("preserves preset zlib bytes through bounded parallel batches with no Workers", async () => {
    const [vector] = zlibDictionaryWrites(
      await readFile(
        new URL("../../crates/core/tests/fixtures/deflate/zlib-dictionary-write.tsv", import.meta.url),
        "utf8",
      ),
    );
    const dictionary = vector!.dictionary;
    const plain = Uint8Array.from(
      { length: 4 * 128 * 1024 },
      (_, at) => dictionary[dictionary.length - 900 + at % 900]!,
    );
    const options = { zlibDictionary: dictionary };
    const expected = new Uint8Array(
      await new Response(compressStream(source(plain, 11127), "deflate", options)).arrayBuffer(),
    );
    const result = await encodeDeflateParallel(plain, "deflate", { ...options, maxOutputBytes: expected.length });
    expect(result).toEqual(expected);
    expect(new Uint8Array(inflateSync(result, { dictionary }))).toEqual(plain);
    expect(() => inflateRawSync(result.subarray(6, -4))).toThrow();
    const stream = compressStream(source(plain, 17111), "deflate", { ...options, parallelDeflate: {} });
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(expected);
    await expect(encodeDeflateParallel(plain, "deflate", {
      ...options,
      maxOutputBytes: expected.length - 1,
    })).rejects.toMatchObject({ code: "budget-exceeded" });
  });

  it("cancels an input waiting for the preset identifier", async () => {
    const { dictionary, wire } = (zlibDictionaries(
      await readFile(
        new URL("zlib-dictionary.tsv", new URL("../../crates/core/tests/fixtures/deflate/", import.meta.url)),
        "utf8",
      ),
    ))[0]!;
    const waiting = Promise.withResolvers<void>();
    const stop = new Error("cancelled while waiting for DICTID");
    let reason: unknown;
    let sent = false;
    const producer = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) waiting.resolve();
        else controller.enqueue(wire.subarray(0, 2));
        sent = true;
      },
      cancel(error) {
        reason = error;
      },
    }, { highWaterMark: 0 });
    const controller = new AbortController();
    const reader = decompressStream(producer, "deflate", { zlibDictionary: dictionary, signal: controller.signal })
      .getReader();
    const pending = expect(reader.read()).rejects.toBe(stop);
    await waiting.promise;
    controller.abort(stop);
    await pending;
    expect(reason).toBe(stop);
    expect(producer.locked).toBe(false);
  });

  it("rejects a valid raw match beyond the window declared by its zlib wrapper", async () => {
    // The prefix has a unique byte pair at every offset and repeats at distance 512.
    const bytes = Uint8Array.from({ length: 1536 }, (_, index) => index & 1 ? (index >>> 1) & 255 : 0);
    const packed = new Uint8Array(deflateSync(bytes, { strategy: constants.Z_FIXED }));
    expect(await decode(packed, "deflate", 7)).toEqual(bytes);
    packed.set([0x08, 0x1d]); // DEFLATE with a 256-byte window and a correct FCHECK.
    await expect(decode(packed, "deflate", 7)).rejects.toThrow("declared history window");
  });
});
