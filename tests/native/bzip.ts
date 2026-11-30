/**
 * BZip2 cases of the equivalence suite: a decoder that uses a backend's BZip2 kernel must give the same bytes, result,
 * work counters, yields and errors as the decoder that runs its TypeScript loops, for every fixture, for corrupt and
 * cut copies, and at every tested limit. The TypeScript decoder is the oracle; nothing here derives an expectation
 * from the backend under test.
 *
 * A BZip2 block CRC is checked only after the whole block is decoded, so a flipped bit reaches the kernel's phases
 * before any checksum can stop it. No checksum-free copy is needed.
 */
import { it } from "node:test";
import { expect } from "@std/expect";
import { decodeBase64 } from "@std/encoding/base64";
import { crc32 } from "../../src/hash.ts";
import { createBzipDecoder, createFormatLedger } from "../../src/codec/bzip/mod.ts";
import type { BzipOptionsType, BzipResultType } from "../../src/codec/bzip/mod.ts";
import type { Native } from "../../src/native/types.ts";
import { createBlobSource } from "../../src/source.ts";
import fixture from "../fixtures/bzip/independent.json" with { type: "json" };

/** The error fields a caller can observe. */
function reason(error: unknown) {
  return {
    name: (error as Error).name,
    code: (error as { code?: string }).code,
    message: (error as Error).message,
  };
}

/** Everything a caller sees from one decode: the bytes, the yields, and the result or the errors. */
interface OutcomeType {
  readonly length: number;
  readonly crc: number;
  readonly yields: number;
  readonly stream: unknown;
  readonly result?: BzipResultType;
  readonly finished?: ReturnType<typeof reason>;
}

/** Decodes `input` and records what a caller sees. */
async function outcome(input: Uint8Array, options: BzipOptionsType, native?: Native): Promise<OutcomeType> {
  let yields = 0;
  const decoder = createBzipDecoder(createBlobSource(new Blob([new Uint8Array(input)])), {
    ...options,
    ...(options.yield ? { yield: () => (yields++, Promise.resolve()) } : {}),
    ...(native ? { native } : {}),
  });
  let length = 0;
  let state = 0xffffffff;
  let stream: unknown;
  try {
    for await (const part of decoder.stream) {
      length += part.length;
      state = crc32(part, state);
    }
  } catch (error) {
    stream = reason(error);
  }
  const seen = { length, crc: state, yields, stream };
  try {
    return { ...seen, result: await decoder.finished };
  } catch (error) {
    return { ...seen, finished: reason(error) };
  }
}

/** The option sets each case runs with: defaults, small reads (under the default 4,096 requests for the largest fixture) with a yield callback, and small output chunks. */
const profiles: readonly BzipOptionsType[] = [
  {},
  { inputChunkBytes: 101, yield: () => Promise.resolve() },
  { outputChunkBytes: 4096, inputChunkBytes: 4093 },
];

/**
 * How many corrupt and cut copies each stream gets. The large `multiblock` stream takes about 40 times as long to
 * decode as the others, so it gets fewer copies. The counts keep the Wasm suite inside the 10-minute limit of the
 * shuffled, repeated coverage run in CI, which runs every case three times and once more under coverage.
 */
const copies: Record<string, number> = {
  binary: 24,
  "run-boundaries": 24,
  "level-3": 24,
  "long-run": 24,
  multiblock: 6,
};

/** The fractions of a full decode's work at which the limit cases stop. */
const fractions: Record<string, readonly number[]> = {
  binary: [0.001, 0.1, 0.37, 0.5, 0.9, 0.999, 1],
  "long-run": [0.001, 0.1, 0.37, 0.5, 0.9, 0.999, 1],
  multiblock: [0.1, 0.5, 0.999],
};

/** Registers the BZip2 cases for one backend. */
export function bzipEquivalence(open: () => Native | Promise<Native>): void {
  it("decodes every BZip2 fixture with the same bytes, result, work and yields", async () => {
    const native = await open();
    for (const vector of fixture.fixtures) {
      const input = decodeBase64(vector.packed);
      for (const [index, options] of profiles.entries()) {
        const fast = await outcome(input, options, native);
        expect({ name: vector.name, index, ...fast }).toEqual({
          name: vector.name,
          index,
          ...await outcome(input, options),
        });
        expect(fast.length).toBe(decodeBase64(vector.body).length);
        expect(fast.result?.status).toBe("complete");
      }
    }
  });

  it("fails on corrupt and cut BZip2 streams with the same error, bytes and work", async () => {
    const native = await open();
    for (const [name, count] of Object.entries(copies)) {
      const input = decodeBase64(fixture.fixtures.find((vector) => vector.name === name)!.packed);
      // Flip one bit at evenly spaced positions after the stream header, so the corruption lands in selectors, code
      // lengths, Huffman codes, runs, the origin and the CRCs. Every fourth flip also runs with small reads and a yield
      // callback. Then cut the stream short at evenly spaced lengths.
      const step = Math.max(1, Math.floor((input.length - 4) / count));
      for (let at = 4, flip = 0; at < input.length; at += step, flip++) {
        const corrupt = new Uint8Array(input);
        corrupt[at] = corrupt[at]! ^ (1 << (at % 8));
        for (const options of flip % 4 ? [profiles[0]!] : [profiles[0]!, profiles[1]!]) {
          expect({ name, at, ...await outcome(corrupt, options, native) }).toEqual({
            name,
            at,
            ...await outcome(corrupt, options),
          });
        }
      }
      for (
        let length = 4;
        length < input.length;
        length += Math.max(1, Math.floor((input.length - 4) / Math.ceil(count * 2 / 3)))
      ) {
        const cut = input.slice(0, length);
        expect({ name, cut: length, ...await outcome(cut, {}, native) }).toEqual({
          name,
          cut: length,
          ...await outcome(cut, {}),
        });
      }
    }
  });

  it("stops at the same step and decoded-byte limits as the TypeScript loops", async () => {
    const native = await open();
    for (const [name, shares] of Object.entries(fractions)) {
      const input = decodeBase64(fixture.fixtures.find((vector) => vector.name === name)!.packed);
      const full = await outcome(input, {});
      const steps = full.result!.steps;
      const decoded = full.result!.work.decodedBytes;
      for (const fraction of shares) {
        const limits: BzipOptionsType[] = [
          { maxSteps: Math.max(1, Math.floor(steps * fraction)) },
          { maxDecodedBytes: Math.max(1, Math.floor(decoded * fraction)) },
          { ledger: createFormatLedger({ maxDecodedBytes: Math.max(1, Math.floor(decoded * fraction)) }) },
        ];
        for (const options of limits) {
          // A ledger is stateful, so each run gets a fresh one with the same limit.
          const fresh = (): BzipOptionsType =>
            options.ledger
              ? { ledger: createFormatLedger({ maxDecodedBytes: Math.max(1, Math.floor(decoded * fraction)) }) }
              : options;
          expect({ name, fraction, ...await outcome(input, fresh(), native) }).toEqual({
            name,
            fraction,
            ...await outcome(input, fresh()),
          });
        }
      }
    }
  });
}
