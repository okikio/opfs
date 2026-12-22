import { describe, it } from "node:test";
import { concat } from "@std/bytes/concat";
import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import { decodeLzo1x, encodeLzo1x, readLzo1x } from "#src/codec/lzo/mod.ts";
import { createByteSource } from "#src/source.ts";
import { expectBytes } from "../harness/bytes.ts";
import { lzoCases } from "../fixtures/lzo/cases.ts";
import fixtures from "../fixtures/lzo/liblzo2.json" with { type: "json" };

describe("bounded LZO1X blocks", () => {
  for (const [name, fixture] of Object.entries(lzoCases())) {
    it(`decodes the liblzo2 ${name} block through one-byte source windows`, async () => {
      const packed = decodeBase64(fixtures[name as keyof typeof fixtures]);
      const chunks = await Array.fromAsync(readLzo1x(createByteSource(packed), {
        decodedBytes: fixture.input.length,
        readBytes: 1,
        chunkBytes: 127,
      }));
      expect(chunks.every((chunk) => chunk.length <= 127)).toBe(true);
      expectBytes(concat(chunks), fixture.input, name);
    });

    it(`writes and reads the ${name} plaintext with an exact packed budget`, async () => {
      const packed = encodeLzo1x(fixture.input);
      expectBytes(encodeLzo1x(fixture.input, { maxOutputBytes: packed.length }), packed, name);
      expect(() => encodeLzo1x(fixture.input, { maxOutputBytes: packed.length - 1 })).toThrow("output");
      const plain = await decodeLzo1x(createByteSource(packed), { readBytes: 2, decodedBytes: fixture.input.length });
      expectBytes(plain, fixture.input, name);
    });
  }

  it("keeps version 1 zero runs and following literals distinct", async () => {
    const packed = Uint8Array.of(17, 1, 18, 42, 31, 255, 255, 2, 9, 8, 7, 17, 0, 0);
    const plain = concat([Uint8Array.of(42), new Uint8Array(27), Uint8Array.of(9, 8, 7)]);
    const output = concat(await Array.fromAsync(readLzo1x(createByteSource(packed), { readBytes: 1, chunkBytes: 3 })));
    expectBytes(output, plain, "LZO1X version 1");
  });

  it("owns overlapping input windows when a source reuses its storage", async () => {
    const packed = decodeBase64(fixtures.literal);
    const reused = new Uint8Array(2);
    const plain = concat(
      await Array.fromAsync(readLzo1x({
        size: packed.length,
        stability: "caller",
        async read(offset, length) {
          reused.set(packed.subarray(offset, offset + length));
          return reused.subarray(0, length);
        },
      }, { readBytes: 2, chunkBytes: 23 })),
    );
    expectBytes(plain, lzoCases().literal.input, "reused source");
  });

  it("uses the previous literal count to distinguish the two short match forms", async () => {
    const near = Uint8Array.of(18, 65, 0, 0, 17, 0, 0);
    expectBytes(await decodeLzo1x(createByteSource(near)), Uint8Array.of(65, 65, 65), "two-byte near match");
    const initial = Uint8Array.from({ length: 2049 }, (_, at) => at % 127);
    const distant = concat([Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 246), initial, Uint8Array.of(0, 0, 17, 0, 0)]);
    expectBytes(
      concat(await Array.fromAsync(readLzo1x(createByteSource(distant), { readBytes: 17, chunkBytes: 257 }))),
      concat([initial, initial.subarray(0, 3)]),
      "three-byte distant match",
    );
  });

  it("rejects trailing data, invalid history, short input, and insufficient output budgets", async () => {
    const tiny = decodeBase64(fixtures.tiny);
    await expect(decodeLzo1x(createByteSource(concat([tiny, Uint8Array.of(0)])))).rejects.toThrow("trailing");
    await expect(decodeLzo1x(createByteSource(Uint8Array.of(18, 65, 64, 1, 17, 0, 0)))).rejects.toThrow("history");
    await expect(decodeLzo1x(createByteSource(tiny.subarray(0, -1)))).rejects.toThrow("Truncated");
    await expect(decodeLzo1x(createByteSource(tiny), { maxOutputBytes: 2 })).rejects.toThrow("Output byte limit");
    await expect(decodeLzo1x(createByteSource(tiny), { decodedBytes: 4 })).rejects.toThrow("plaintext size");
    await expect(decodeLzo1x(createByteSource(tiny), { maxOutputBytes: (64 << 20) + 1 })).rejects.toThrow("capped");
    await expect(decodeLzo1x(createByteSource(Uint8Array.of(17, 2, 17, 0, 0)))).rejects.toThrow("version");
  });

  it("aborts a pending source window without waiting on the borrowed source", async () => {
    const controller = new AbortController();
    const pending = Promise.withResolvers<Uint8Array>();
    const started = Promise.withResolvers<void>();
    const output = readLzo1x(
      {
        size: 3,
        stability: "caller",
        read() {
          started.resolve();
          return pending.promise;
        },
      },
      { signal: controller.signal },
    );
    const result = output.next();
    await started.promise;
    const reason = new Error("Stop LZO1X");
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    pending.resolve(Uint8Array.of(17, 0, 0));
  });

  it("uses the intrinsic byte extent when admitting writer input", () => {
    const actual = Uint8Array.of(0, 128, 255);
    const wrapped = Uint8Array.of(9, ...actual, 9).subarray(1, 4);
    Object.defineProperty(wrapped, "length", { value: Number.MAX_SAFE_INTEGER });
    expectBytes(encodeLzo1x(wrapped), encodeLzo1x(actual), "intrinsic source extent");
  });
});
