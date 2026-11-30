/**
 * LZ4 cases of the equivalence suite: a decoder that uses a backend's LZ4 kernel must give the same bytes, result,
 * work counters and errors as the decoder with the TypeScript kernel, for every fixture and for corrupt copies of
 * them. The TypeScript decoder is the oracle; nothing here derives an expectation from the backend under test.
 */
import { it } from "node:test";
import { expect } from "@std/expect";
import { decodeBase64 } from "@std/encoding/base64";
import { hash32, XxHash32 } from "../../src/codec/lz4/block.ts";
import { createLz4Decoder } from "../../src/codec/lz4/mod.ts";
import type { Native } from "../../src/native/types.ts";
import fixtures from "../fixtures/lz4/independent.json" with { type: "json" };
import { bytes } from "./kernels.ts";

/** Splits `input` into a stream of `size`-byte chunks. */
function chunks(input: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= input.length) return controller.close();
      controller.enqueue(input.slice(at, at + size));
      at += size;
    },
  }, { highWaterMark: 0 });
}

/** The error fields a caller can observe. */
function reason(error: unknown) {
  return {
    name: (error as Error).name,
    code: (error as { code?: string }).code,
    message: (error as Error).message,
  };
}

/** Everything a caller sees from one decode: the bytes and result, or the stream and `finished` errors. */
async function outcome(input: Uint8Array, native?: Native) {
  const decoder = createLz4Decoder(chunks(input, 4093), { outputChunkBytes: 4096, ...(native ? { native } : {}) });
  const parts: number[] = [];
  let stream: unknown;
  try {
    for await (const part of decoder.stream) parts.push(...part);
  } catch (error) {
    stream = reason(error);
  }
  try {
    return { bytes: parts.length, hash: hash32(Uint8Array.from(parts)), stream, result: await decoder.finished };
  } catch (error) {
    return { bytes: parts.length, hash: hash32(Uint8Array.from(parts)), stream, finished: reason(error) };
  }
}

/**
 * The frame with its block and content checksums removed, so a corrupt block reaches the block kernel instead of
 * failing its checksum first. The header checksum is computed again; only the frame fields are rewritten.
 */
function unchecked(frame: Uint8Array): Uint8Array {
  const flags = frame[4]!;
  const descriptor = frame.slice(4, 6 + (flags & 8 ? 8 : 0) + (flags & 1 ? 4 : 0));
  descriptor[0] = flags & ~(16 | 4);
  const parts: Uint8Array[] = [frame.slice(0, 4), descriptor, Uint8Array.of((hash32(descriptor) >>> 8) & 255)];
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  let at = 4 + descriptor.length + 1;
  while (true) {
    const encoded = view.getUint32(at, true);
    if (encoded === 0) break;
    const size = encoded & 0x7fffffff;
    parts.push(frame.slice(at, at + 4 + size));
    at += 4 + size + (flags & 16 ? 4 : 0);
  }
  parts.push(new Uint8Array(4));
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Registers the LZ4 cases for one backend. */
export function lz4Equivalence(open: () => Native | Promise<Native>): void {
  it("hashes XXH32 like the TypeScript kernel for every short length, split and reset", async () => {
    const native = await open();
    const input = bytes(600, 5);
    for (let length = 0; length <= 80; length++) {
      expect(native.lz4!.hash(input.subarray(0, length))).toBe(hash32(input.subarray(0, length)));
    }
    for (const size of [1, 15, 16, 17, 333]) {
      const hash = native.lz4!.createXxh32();
      for (let at = 0; at < input.length; at += size) hash.update(input.subarray(at, at + size));
      expect(hash.digest()).toBe(hash32(input));
      hash.reset();
      expect(hash.digest()).toBe(new XxHash32().digest());
      hash[Symbol.dispose]?.();
    }
  });

  it("decodes every independent LZ4 fixture with the same bytes, result and work", async () => {
    const native = await open();
    for (const [name, fixture] of Object.entries(fixtures.frames)) {
      const input = decodeBase64(fixture.archive);
      const fast = await outcome(input, native);
      expect({ name, ...fast }).toEqual({ name, ...await outcome(input) });
      expect(fast.bytes).toBe(decodeBase64(fixture.body).length);
      expect(fast.result?.status).toBe("complete");
    }
  });

  it("fails on corrupt and truncated LZ4 frames with the same error, bytes and work", async () => {
    const native = await open();
    const frames = ["independent", "dependent", "overlap", "block7", "no-checksum", "content-only"] as const;
    for (
      const [name, input] of frames.flatMap((name) => {
        const frame = decodeBase64(fixtures.frames[name].archive);
        return [[name, frame], [`${name} unchecked`, unchecked(frame)]] as const;
      })
    ) {
      // Flip one bit at evenly spaced positions after the header, so the corruption lands in tokens, offsets,
      // lengths, literals and checksums. Then cut the frame short at evenly spaced lengths.
      const step = Math.max(1, Math.floor((input.length - 7) / 48));
      for (let at = 7; at < input.length; at += step) {
        const corrupt = new Uint8Array(input);
        corrupt[at] = corrupt[at]! ^ (1 << (at % 8));
        expect({ name, at, ...await outcome(corrupt, native) }).toEqual({ name, at, ...await outcome(corrupt) });
      }
      for (let length = 7; length < input.length; length += step) {
        const cut = input.slice(0, length);
        expect({ name, length, ...await outcome(cut, native) }).toEqual({ name, length, ...await outcome(cut) });
      }
    }
    for (const [name, encoded] of Object.entries(fixtures.controls)) {
      const input = decodeBase64(encoded);
      expect({ name, ...await outcome(input, native) }).toEqual({ name, ...await outcome(input) });
    }
  });

  it("measures and decodes hand-built LZ4 blocks with the same sizes and errors", async () => {
    const native = await open();
    const blocks = [
      Uint8Array.of(),
      Uint8Array.of(0x10, 0x61, 0),
      Uint8Array.of(0x10, 0x61, 9, 0, 0x10, 0x62),
      Uint8Array.of(0xf0),
      Uint8Array.of(0xf0, 255, 255),
      Uint8Array.of(0x50, 1, 2),
      Uint8Array.of(0x10, 0x61, 1, 0),
      Uint8Array.of(0x1f, 0x61, 1, 0, 0, 0x50, 0x62, 0x63, 0x64, 0x65, 0x66),
      Uint8Array.of(0x1f, 0x61, 1, 0, 255, 255, 3, 0x50, 0x62, 0x63, 0x64, 0x65, 0x66),
    ];
    const history = bytes(70_000, 9);
    const run = (kernel: Native["lz4"], block: Uint8Array, previous: Uint8Array, maximum: number) => {
      try {
        const size = kernel!.measure(block, previous.length, maximum);
        return { size, bytes: Array.from(kernel!.decode(block, previous, size)) };
      } catch (error) {
        return reason(error);
      }
    };
    const { pure } = await import("../../src/native/mod.ts");
    for (const block of blocks) {
      for (const previous of [new Uint8Array(), history.subarray(0, 3), history]) {
        for (const maximum of [4, 24, 65536]) {
          expect(run(native.lz4, block, previous, maximum)).toEqual(run(pure.lz4, block, previous, maximum));
        }
      }
    }
  });
}
