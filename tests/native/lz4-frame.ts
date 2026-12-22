/** Full-frame parity shared by the C ABI, Node-API and Wasm consumer tests. @module */
import { readFile } from "node:fs/promises";
import { decodeBase64 } from "@std/encoding/base64";
import presets from "#tests/fixtures/lz4/dictionary.json" with { type: "json" };
import { createLz4Decoder } from "#src/codec/lz4/mod.ts";
import independent from "#tests/fixtures/lz4/parallel.json" with { type: "json" };
import { expect } from "@std/expect";
import type { Native } from "#src/native/types.ts";
import type { Lz4FrameOfferType, Lz4FrameStepType } from "#src/native/lz4.ts";

import { lz4Frames } from "#tests/harness/lz4-frame.ts";

export async function lz4FrameEquivalence(native: Native): Promise<void> {
  const open = native.createLz4FrameDecoder;
  if (!open) throw new Error("The backend does not expose the native LZ4 frame reader.");
  const text = await readFile(new URL("../../crates/core/tests/fixtures/lz4-frame.tsv", import.meta.url), "utf8");
  for (const { profile, wire, plain } of lz4Frames(text)) {
    const length = plain.length;
    const limits = { maxSourceBytes: wire.length + 1, maxDecodedBytes: length, maxBlocks: 4, maxBlockBytes: 65536 };
    for (const [sourceChunk, outputChunk] of [[1, 229], [239, 65536]] as const) {
      using decoder = open.call(native, limits);
      let offset = 0;
      let cursor = 0;
      let end = Math.min(wire.length, sourceChunk);
      let result: Lz4FrameStepType;
      const output = new Uint8Array(length);
      do {
        result = decoder.step(wire.subarray(offset, end), outputChunk, end === wire.length);
        offset += result.read;
        output.set(result.bytes, cursor);
        cursor += result.bytes.length;
        if (result.status === "input") {
          expect(offset).toBe(end);
          end = Math.min(wire.length, end + sourceChunk);
        }
      } while (result.status !== "done");
      expect(offset).toBe(wire.length);
      expect(cursor).toBe(length);
      expect(output).toEqual(plain);
      expect(result.decodedBytes).toBe(length);
      expect(result.header?.independent).toBe(profile !== "linked");
      expect(result.header?.blockBytes).toBe(65536);
      expect(result.verifiedBlocks).toBe(result.header?.blockChecksum ? result.blocks : 0);
      decoder[Symbol.dispose]();
      expect(() => decoder.step(new Uint8Array(), 1, true)).toThrow("closed");
    }
    if (profile === "stored") {
      const corrupt = wire.slice();
      corrupt[19] = corrupt[19]! ^ 1;
      using decoder = open.call(native, limits);
      expect(() => decoder.step(corrupt, 65536, true)).toThrow("checksum");
      using cut = open.call(native, limits);
      expect(() => cut.step(wire.subarray(0, -1), 65536, true)).toThrow("invalid");
      using limited = open.call(native, { ...limits, maxDecodedBytes: length - 1 });
      expect(() => limited.step(wire, 65536, true)).toThrow("work");
    }
  }
}

/** Verify that the foreign adapter pauses for each exact grant before publishing its plaintext. */
export async function lz4FrameAdmission(native: Native): Promise<void> {
  const open = native.createLz4FrameDecoder;
  if (!open) throw new Error("Missing native LZ4 frame reader.");
  const text = await readFile(new URL("../../crates/core/tests/fixtures/lz4-frame.tsv", import.meta.url), "utf8");
  const fixture = lz4Frames(text).find(({ profile }) => profile === "linked");
  if (!fixture) throw new Error("Missing linked LZ4 fixture.");
  const { wire, plain } = fixture;
  const limits = { maxSourceBytes: wire.length, maxDecodedBytes: plain.length, maxBlockBytes: 65536 };
  using decoder = open.call(native, limits);
  if (!decoder.offer) throw new Error("Missing native LZ4 admission.");
  const output = new Uint8Array(plain.length);
  const grants: number[] = [];
  let grant: number | undefined;
  let admitted = 0;
  let read = 0;
  let written = 0;
  let result: Lz4FrameOfferType;
  do {
    result = decoder.offer(wire.subarray(read), 8191, true, grant);
    read += result.read;
    output.set(result.bytes, written);
    written += result.bytes.length;
    expect(result.decodedBytes).toBe(admitted);
    grant = result.status === "admit" ? result.decodedBlockBytes : undefined;
    if (grant !== undefined) {
      grants.push(grant);
      admitted += grant;
    }
  } while (result.status !== "done");
  expect(grants).toEqual([65536, 65536, 99]);
  expect(result.verifiedBlocks).toBe(grants.length);
  expect(read).toBe(wire.length);
  expect(written).toBe(plain.length);
  expect(output).toEqual(plain);

  using refused = open.call(native, limits);
  if (!refused.offer) throw new Error("Missing native LZ4 admission.");
  const before = refused.offer(wire, 8191, true);
  expect(before.status).toBe("admit");
  expect(before.decodedBytes).toBe(0);
  expect(before.bytes.length).toBe(0);
  expect(() => refused.offer!(wire.subarray(before.read), 8191, true, 65535)).toThrow("work");
}

/** Verify complete native frames with multiple independent compressed blocks and the linked fallback. */
export async function lz4FrameParallel(native: Native): Promise<void> {
  const read = native.readLz4FrameParallel;
  if (!read) throw new Error("Missing native parallel LZ4 frames.");
  const wire = decodeBase64(independent.wire);
  const shared = new Uint8Array(new SharedArrayBuffer(wire.length + 15));
  shared.set(wire, 7);
  const input = shared.subarray(7, 7 + wire.length);
  for (const workers of [1, 2, 4]) {
    const result = read(input, independent.decoded + 5, { workers });
    const sum = await crypto.subtle.digest("SHA-256", new Uint8Array(result.bytes));
    expect(Array.from(new Uint8Array(sum), (byte) => byte.toString(16).padStart(2, "0")).join("")).toBe(
      independent.sha256,
    );
    expect(result).toMatchObject({
      status: "done",
      read: wire.length,
      decodedBytes: independent.decoded,
      blocks: 3,
      verifiedBlocks: 3,
      header: { independent: true },
    });
    expect(result.bytes.length).toBe(independent.decoded);
  }
  expect(new Uint8Array(input)).toEqual(wire);
  const corpus = await readFile(new URL("../../crates/core/tests/fixtures/lz4-frame.tsv", import.meta.url), "utf8");
  const linked = lz4Frames(corpus).find(({ profile }) => profile === "linked")!;
  const result = read(linked.wire, linked.plain.length, { workers: 4 });
  expect(result.bytes).toEqual(linked.plain);
  expect(result.header?.independent).toBe(false);

  const corrupted = wire.slice();
  corrupted[corrupted.length - 1] = corrupted[corrupted.length - 1]! ^ 1;
  expect(() => read(corrupted, independent.decoded, { workers: 4 })).toThrow("checksum");
  expect(() => read(wire, independent.decoded - 1)).toThrow("admitted");
  expect(() => read(wire, independent.decoded, { maxBlocks: 1 })).toThrow("admitted");
  expect(() => read(wire, independent.decoded, { workers: 5 })).toThrow("one to four");
}

/** Keep dictionary selection in the portable frame parser and execute the matches in the native kernel. */
export async function lz4DictionaryEquivalence(native: Native): Promise<void> {
  const preset = decodeBase64(presets.dictionary);
  const plain = decodeBase64(presets.plain);
  for (const profile of ["independent", "linked", "untagged"] as const) {
    const decoder = createLz4Decoder(new Blob([decodeBase64(presets[profile])]).stream(), {
      native,
      dictionary: (id) => id === presets.id || id === undefined ? preset : undefined,
    });
    expect(new Uint8Array(await new Response(decoder.stream).arrayBuffer())).toEqual(plain);
    expect(await decoder.finished).toMatchObject({ blocks: 3, integrity: "checksum-verified" });
  }
}
