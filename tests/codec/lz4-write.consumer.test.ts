import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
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

it("reproduces the Rust parity fixture and verifies its bytes with liblz4", async () => {
  const fixture = await readFile(new URL("../../crates/core/tests/fixtures/lz4-write.tsv", import.meta.url), "utf8");
  for (const line of fixture.trimEnd().split("\n")) {
    if (line.startsWith("#")) continue;
    const [profile, length, block, strategy, blockHash, contentHash, size, hex] = line.split("\t");
    let state = 0x167fa227;
    const plain = Uint8Array.from({ length: Number(length) }, (_, index) => {
      if (profile === "repeat") return 123;
      if (profile !== "mixed" || index < 65536) return index % 37;
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state & 255;
    });
    const options = {
      blockBytes: Number(block) as 65536 | 262144 | 1048576 | 4194304,
      strategy: strategy === "fast" ? "fast" as const : "stored" as const,
      blockChecksum: blockHash === "1",
      contentChecksum: contentHash === "1",
      ...(size === "1" ? { contentSize: plain.length } : {}),
      maxInputChunkBytes: Math.max(1, plain.length),
    };
    const encoder = createLz4Encoder(new Blob([plain]).stream(), options);
    const wire = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
    const expected = Uint8Array.from(hex!.match(/../g)!, (pair) => Number.parseInt(pair, 16));
    expectBytes(wire, expected, `${profile}/${length} TypeScript wire`);
    expect((await encoder.finished).status).toBe("complete");
    const consumed = spawnSync(env.OPFS_LZ4 ?? "lz4", ["-q", "-dc"], {
      input: wire,
      maxBuffer: plain.length + 8192,
      timeout: 30_000,
    });
    expect(consumed.error).toBeUndefined();
    expect(consumed.signal).toBeNull();
    expect(consumed.status, consumed.stderr.toString()).toBe(0);
    expectBytes(consumed.stdout, plain, `${profile}/${length} Rust parity fixture via liblz4`);
  }
});
