import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeBase64 } from "@std/encoding/base64";
import { env } from "node:process";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import {
  createLegacyLz4Decoder,
  createLegacyLz4Encoder,
  createLz4Decoder,
  createLz4Encoder,
} from "#src/codec/lz4/mod.ts";
import { linkedWritePlain } from "#tests/harness/lz4-linked-write.ts";
import { expectBytes } from "#tests/harness/bytes.ts";
import corpus from "#tests/fixtures/lz4/dictionary.json" with { type: "json" };

it("exchanges legacy empty, short, and multi-block frames with liblz4", async () => {
  let random = 0x2f7ac149;
  const multi = Uint8Array.from({ length: 8 * 1024 * 1024 + 17 }, () => {
    random ^= random << 13;
    random ^= random >>> 17;
    random ^= random << 5;
    return random & 255;
  });
  const run = (args: string[], bytes: Uint8Array) => {
    const result = spawnSync(env.OPFS_LZ4 ?? "lz4", args, { input: bytes, maxBuffer: 10 * 1024 * 1024 });
    expect(result.status, result.error?.message ?? result.stderr.toString()).toBe(0);
    return new Uint8Array(result.stdout);
  };
  for (const plain of [multi.subarray(0, 0), multi.subarray(0, 5), multi]) {
    const cliWire = run(["-q", "-l", "-c"], plain);
    const reader = createLegacyLz4Decoder(new Blob([cliWire]).stream(), { maxInputChunkBytes: cliWire.length });
    expectBytes(new Uint8Array(await new Response(reader.stream).arrayBuffer()), plain, "legacy CLI to TypeScript");
    expect((await reader.finished).integrity).toBe("not-provided");

    const writer = createLegacyLz4Encoder(new Blob([plain]).stream(), {
      maxInputChunkBytes: Math.max(1, plain.length),
    });
    const wire = new Uint8Array(await new Response(writer.stream).arrayBuffer());
    const blocks = Math.ceil(plain.length / (8 * 1024 * 1024));
    expect(await writer.finished).toMatchObject({ status: "complete", compressedBlocks: blocks, storedBlocks: 0 });
    if (plain === multi) expect(new DataView(wire.buffer).getUint32(4, true)).toBeGreaterThan(8 * 1024 * 1024);
    expectBytes(run(["-q", "-dc"], wire), plain, "legacy TypeScript to CLI");
  }
});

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

it("writes preset-dependent frames that liblz4 can read with the supplied dictionary", async () => {
  const directory = await mkdtemp(join(tmpdir(), "opfs-lz4-writer-"));
  try {
    const preset = decodeBase64(corpus.dictionary);
    const plain = decodeBase64(corpus.plain);
    const file = join(directory, "preset.bin");
    await writeFile(file, preset);
    const reference = await readFile(
      new URL("../../crates/core/tests/fixtures/lz4-dictionary-write.tsv", import.meta.url),
      "utf8",
    );
    for (const row of reference.trimEnd().split("\n")) {
      const [profile, hex] = row.split("\t");
      const id = profile === "tagged" ? corpus.id : profile === "zero" ? 0 : undefined;
      const mutable = new Uint8Array(70 * 1024);
      mutable.fill(0xaa);
      mutable.set(preset, mutable.length - preset.length);
      const source = new Blob([plain]).stream();
      const encoder = createLz4Encoder(source, {
        dictionary: { bytes: mutable, ...(id === undefined ? {} : { id }) },
        ...(profile === "zero" ? {} : { contentSize: plain.length }),
        outputChunkBytes: 7,
      });
      expect(source.locked).toBe(false);
      mutable.fill(0);
      const wire = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
      const expected = Uint8Array.from(hex!.match(/../g)!, (pair) => Number.parseInt(pair, 16));
      expectBytes(wire, expected, `${profile} dictionary parity`);
      expect(await encoder.finished).toMatchObject({ status: "complete", compressedBlocks: 1 });

      const consumed = spawnSync(env.OPFS_LZ4 ?? "lz4", ["-q", "-dc", "-D", file], {
        input: wire,
        maxBuffer: 8192,
        timeout: 10_000,
      });
      expect(consumed.error).toBeUndefined();
      expect(consumed.status, consumed.stderr.toString()).toBe(0);
      expectBytes(consumed.stdout, plain, `${profile} dictionary via liblz4`);

      const without = createLz4Decoder(new Blob([wire]).stream());
      await expect(new Response(without.stream).arrayBuffer()).rejects.toThrow();
      await expect(without.finished).rejects.toThrow();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("liblz4 reads linked blocks after a stored block and with a first-block preset", async () => {
  const plain = linkedWritePlain();
  const directory = await mkdtemp(join(tmpdir(), "opfs-lz4-linked-"));
  try {
    const bytes = plain.slice(3, 515);
    const path = join(directory, "preset.bin");
    await writeFile(path, bytes);
    for (const dictionary of [undefined, { id: 0, bytes }]) {
      const writer = createLz4Encoder(new Blob([plain]).stream(), {
        blockMode: "linked",
        ...(dictionary ? { dictionary } : {}),
        maxInputChunkBytes: plain.length,
        outputChunkBytes: 911,
      });
      const wire = new Uint8Array(await new Response(writer.stream).arrayBuffer());
      expect(wire[4]! & 0x20).toBe(0);
      expect(await writer.finished).toMatchObject({
        status: "complete",
        storedBlocks: dictionary ? 0 : 1,
        compressedBlocks: dictionary ? 5 : 4,
      });
      const result = spawnSync(env.OPFS_LZ4 ?? "lz4", ["-qdc", ...(dictionary ? ["-D", path] : [])], {
        input: wire,
        maxBuffer: plain.length + 4096,
        timeout: 10_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr.toString()).toBe(0);
      expectBytes(result.stdout, plain, "liblz4 linked writer");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
