import { describe, it } from "node:test";
import { deflateRawSync } from "node:zlib";
import { expect } from "@std/expect";
import { zipInflate } from "#src/archive/zip/deflate.ts";
import { openZip } from "#src/archive/zip/mod.ts";
import { createByteSource } from "#src/source.ts";
import { zipDeflated, zipFixture } from "#tests/harness/zip.ts";

const nativeRawDeflate = typeof globalThis.DecompressionStream === "function";

describe("ZIP method-8 reads", () => {
  it("reads independently encoded bytes across the output window and verifies their CRC", async () => {
    const bytes = Uint8Array.from({ length: 132011 }, (_, index) => index % 251);
    const zip = await openZip(createByteSource(zipFixture([zipDeflated("large.bin", bytes)])));
    const offset = 65519;
    const result = await zip.read(zip.entries[0]!.id, { offset, length: 38, verify: true });
    expect(result.bytes).toEqual(bytes.slice(offset, offset + 38));
    expect(result.integrity).toBe("checksum-verified");
    expect(result.work.decodedBytes).toBe(bytes.length);
    expect(result.work.outputBytes).toBe(38);
  });

  it("stops after the selected prefix within its exact decode budget on the portable path", {
    skip: nativeRawDeflate,
  }, async () => {
    const bytes = Uint8Array.from({ length: 132011 }, (_, index) => index % 251);
    const zip = await openZip(createByteSource(zipFixture([zipDeflated("large.bin", bytes)])));
    const offset = 65537;
    const length = 11;
    const result = await zip.read(zip.entries[0]!.id, { offset, length, maxDecodedBytes: offset + length });
    expect(result.bytes).toEqual(bytes.slice(offset, offset + length));
    expect(result.integrity).toBe("checksum-pending");
    expect(result.work.decodedBytes).toBe(offset + length);
  });

  it("admits shared input at the host preview decoder boundary", {
    skip: !nativeRawDeflate || typeof SharedArrayBuffer !== "function",
  }, async (context) => {
    const decoder = zipInflate(false);
    if (!decoder) {
      context.skip("Host raw DEFLATE decoder unavailable");
      return;
    }
    const plain = Uint8Array.from({ length: 700 }, (_, index) => index % 251);
    const packed = deflateRawSync(plain);
    const shared = new Uint8Array(new SharedArrayBuffer(packed.length));
    shared.set(packed);
    const input = new ReadableStream<Uint8Array>({
      start(output) {
        output.enqueue(shared);
        output.close();
      },
    });
    const decoded = new Uint8Array(await new Response(input.pipeThrough(decoder)).arrayBuffer());
    expect(decoded).toEqual(plain);
  });

  it("rejects decoded bytes that disagree with the stored CRC", async () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const packed = deflateRawSync(Uint8Array.of(1, 2, 4));
    const zip = await openZip(createByteSource(zipFixture([{ name: "crc.bin", bytes, packed }])));
    await expect(zip.read(zip.entries[0]!.id)).rejects.toMatchObject({ code: "checksum-mismatch" });
  });

  it("verifies the final block at the declared compressed boundary even when size and CRC match", async () => {
    const bytes = Uint8Array.of(65);
    const encoded = deflateRawSync(bytes);
    for (const packed of [encoded.subarray(0, -1), Uint8Array.of(...encoded, 0)]) {
      const zip = await openZip(createByteSource(zipFixture([{ name: "boundary.bin", bytes, packed }])));
      await expect(zip.read(zip.entries[0]!.id)).rejects.toMatchObject({ code: "invalid-archive" });
    }
  });
});
