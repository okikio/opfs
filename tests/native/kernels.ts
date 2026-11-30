/**
 * The equivalence suite that every native kernel backend must pass.
 *
 * The TypeScript kernels in `src/hash.ts` are the oracle. A backend must give the same registers, checks and digests
 * for every length and chunk split, and an XZ reader that uses it must give the same bytes, checks, work counters
 * and errors as the reader without it.
 */
import { it } from "node:test";
import { expect } from "@std/expect";
import { decodeBase64 } from "@std/encoding/base64";
import { createBlobSource } from "../../src/source.ts";
import { openXz } from "../../src/archive/xz/mod.ts";
import { crc32, crc32Bitwise, Crc64, Sha256 } from "../../src/hash.ts";
import type { Native } from "../../src/native/types.ts";
import fixtures from "../fixtures/xz/independent.json" with { type: "json" };
import { lz4Equivalence } from "./lz4.ts";
import { bzipEquivalence } from "./bzip.ts";
import { lzmaEquivalence } from "./lzma.ts";

/** Deterministic bytes, so a failure names a reproducible input. */
export function bytes(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0 || 1;
  for (let at = 0; at < length; at++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[at] = state & 255;
  }
  return out;
}

/** Feeds `input` to `update` in parts of `size` bytes. */
function split(input: Uint8Array, size: number, update: (part: Uint8Array) => void): void {
  for (let at = 0; at < input.length; at += size) update(input.subarray(at, at + size));
}

/** Registers the equivalence cases for one backend. `open` returns the backend for each case. */
export function equivalence(open: () => Native | Promise<Native>): void {
  lz4Equivalence(open);
  bzipEquivalence(open);
  lzmaEquivalence(open);

  it("advances CRC-32 registers like the TypeScript kernel for every short length and chunk split", async () => {
    const native = await open();
    const input = bytes(300, 7);
    for (let length = 0; length <= input.length; length++) {
      expect(native.crc32!(input.subarray(0, length), 0x1234_5678)).toBe(
        crc32Bitwise(input.subarray(0, length), 0x1234_5678),
      );
    }
    for (const size of [1, 3, 7, 8, 9, 64]) {
      let state = 0xffffffff;
      split(input, size, (part) => state = native.crc32!(part, state));
      expect(state).toBe(crc32(input));
    }
    expect(native.crc32!(new Uint8Array(0))).toBe(0xffffffff);
  });

  it("gives the same CRC-64 and SHA-256 as the TypeScript kernels across chunks and resets", async () => {
    const native = await open();
    for (const length of [0, 1, 55, 56, 63, 64, 65, 1000, 2 * 1024 * 1024 + 17]) {
      const input = bytes(length, length + 3);
      const crc64 = native.createCrc64!(), oracle64 = new Crc64();
      const sha = native.createSha256!(), oracle = new Sha256();
      split(input, 4093, (part) => {
        crc64.update(part);
        sha.update(part);
      });
      oracle64.update(input);
      oracle.update(input);
      expect(crc64.hex()).toBe(oracle64.hex());
      // The TypeScript digest finishes the message, so each finished value is compared once per state.
      expect(sha.digest()).toEqual(oracle.digest());
      const shaHex = native.createSha256!(), oracleHex = new Sha256();
      shaHex.update(input);
      oracleHex.update(input);
      expect(shaHex.hex()).toBe(oracleHex.hex());
      crc64.reset();
      sha.reset();
      expect(crc64.hex()).toBe(new Crc64().hex());
      expect(sha.hex()).toBe(new Sha256().hex());
    }
  });

  it("reads every independent XZ fixture with the same bytes, checks, work and errors", async () => {
    const native = await open();
    const source = (input: Uint8Array) => createBlobSource(new Blob([new Uint8Array(input).buffer]));
    for (const value of fixtures.cases) {
      if (!value.supported) continue;
      const input = decodeBase64(value.archive);
      const plain = await (await openXz(source(input))).read();
      const fast = await (await openXz(source(input), { native })).read();
      expect(fast).toEqual(plain);
      const archive = await openXz(source(input));
      const block = archive.blocks[0];
      if (!block || archive.check === "none") continue;
      const corrupt = new Uint8Array(input);
      corrupt[block.checkOffset] = corrupt[block.checkOffset]! ^ 1;
      const reason = async (options = {}) => {
        try {
          await (await openXz(source(corrupt), options)).read();
        } catch (error) {
          return {
            name: (error as Error).name,
            code: (error as { code?: string }).code,
            message: (error as Error).message,
          };
        }
        return undefined;
      };
      const expected = await reason();
      expect(expected?.code).toBe("checksum-mismatch");
      expect(await reason({ native })).toEqual(expected);
    }
  });

  it("closes a state when it is disposed, so a loop can open more states than a module holds at once", async () => {
    const native = await open();
    const first = native.createSha256!();
    const close = first[Symbol.dispose];
    if (close === undefined) return; // The TypeScript kernels hold no outside state.
    close();
    close();
    expect(() => first.update(Uint8Array.of(1))).toThrow(TypeError);
    for (let round = 0; round < 70_000; round++) {
      const check = native.createCrc64!();
      check.update(Uint8Array.of(round & 255));
      check[Symbol.dispose]?.();
    }
  });
}
