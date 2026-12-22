import { spawnSync } from "node:child_process";
import { env } from "node:process";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { createLz4Encoder } from "#src/codec/lz4/mod.ts";
import { expectBytes } from "#tests/harness/bytes.ts";

describe("LZ4 writer independent consumer", () => {
  it("decodes all declared block sizes and both writer strategies with liblz4", async () => {
    const lz4 = env.OPFS_LZ4 ?? "lz4";
    for (const blockBytes of [65536, 262144, 1048576, 4194304] as const) {
      let state = 0x1733eafd;
      const plain = Uint8Array.from({ length: blockBytes + 274 }, (_, index) => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return index < blockBytes ? index % 19 : state & 255;
      });
      for (const strategy of ["fast", "stored"] as const) {
        const encoder = createLz4Encoder(new Blob([plain]).stream(), {
          blockBytes,
          strategy,
          contentSize: plain.length,
          maxInputChunkBytes: plain.length,
        });
        const wire = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
        const receipt = await encoder.finished;
        expect(receipt.status).toBe("complete");
        expect(receipt.compressedBlocks).toBe(strategy === "fast" ? 1 : 0);
        expect(receipt.compressedBlocks + receipt.storedBlocks).toBe(2);
        const consumed = spawnSync(lz4, ["-q", "-dc"], {
          input: wire,
          maxBuffer: plain.length + 8192,
          timeout: 30_000,
        });
        expect(consumed.error).toBeUndefined();
        expect(consumed.signal).toBeNull();
        expect(consumed.status, consumed.stderr.toString()).toBe(0);
        expectBytes(consumed.stdout, plain, `${blockBytes}/${strategy} via liblz4`);
      }
    }
  });
});
