import { describe, it } from "node:test";
import { constants, deflateRawSync, deflateSync } from "node:zlib";
import { expect } from "@std/expect";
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

  it("rejects invalid header checks, preset dictionaries and incorrect Adler-32", async () => {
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

  it("rejects a valid raw match beyond the window declared by its zlib wrapper", async () => {
    // The prefix has a unique byte pair at every offset and repeats at distance 512.
    const bytes = Uint8Array.from({ length: 1536 }, (_, index) => index & 1 ? (index >>> 1) & 255 : 0);
    const packed = new Uint8Array(deflateSync(bytes, { strategy: constants.Z_FIXED }));
    expect(await decode(packed, "deflate", 7)).toEqual(bytes);
    packed.set([0x08, 0x1d]); // DEFLATE with a 256-byte window and a correct FCHECK.
    await expect(decode(packed, "deflate", 7)).rejects.toThrow("declared history window");
  });
});
