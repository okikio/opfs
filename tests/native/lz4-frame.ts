/** Full-frame parity shared by the C ABI, Node-API and Wasm consumer tests. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import type { Native } from "#src/native/types.ts";
import type { Lz4FrameStepType } from "#src/native/lz4.ts";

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
