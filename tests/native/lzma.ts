/**
 * LZMA cases of the equivalence suite: a decoder that uses a backend's LZMA kernel must give the same bytes, result,
 * work counters, yields and errors as the decoder that runs its TypeScript loop, for every fixture, for corrupt and cut
 * copies, and at every tested limit. The TypeScript decoder is the oracle; nothing here derives an expectation from the
 * backend under test.
 *
 * Raw LZMA and LZMA2 have no checksum, so a flipped bit always reaches the kernel; no checksum-free copy is needed. The
 * XZ cases in `kernels.ts` also run this kernel, because `openXz` passes its `native` option to the LZMA2 decoder.
 */
import { it } from "node:test";
import { expect } from "@std/expect";
import { decodeBase64 } from "@std/encoding/base64";
import { crc32 } from "../../src/hash.ts";
import { createFormatLedger, createLzmaDecoder } from "../../src/codec/lzma/mod.ts";
import type { LzmaOptionsType, LzmaResultType } from "../../src/codec/lzma/mod.ts";
import type { Native } from "../../src/native/types.ts";
import { createBlobSource } from "../../src/source.ts";
import fixtures from "../fixtures/lzma/independent.json" with { type: "json" };

type FixtureType = typeof fixtures.cases[number];

/** The framing options of one fixture. */
function framing(fixture: FixtureType): LzmaOptionsType {
  if (fixture.profile === "alone") return { format: "alone" };
  if (fixture.profile === "raw-lzma2") {
    return {
      format: "raw-lzma2",
      dictionary: fixture.dictionary!,
      ...(fixture.size === undefined ? {} : { size: fixture.size }),
    };
  }
  return {
    format: "raw-lzma1",
    properties: new Uint8Array(fixture.properties!),
    ...(fixture.size === undefined ? {} : { size: fixture.size }),
    marker: fixture.marker === "required" ? "required" : "optional",
  };
}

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
  readonly result?: LzmaResultType;
  readonly finished?: ReturnType<typeof reason>;
}

/** Decodes `input` and records what a caller sees. */
async function outcome(input: Uint8Array, options: LzmaOptionsType, native?: Native): Promise<OutcomeType> {
  let yields = 0;
  const decoder = createLzmaDecoder(createBlobSource(new Blob([new Uint8Array(input)])), {
    ...options,
    ...(options.yield ? { yield: () => (yields++, Promise.resolve()) } : {}),
    ...(native ? { native } : {}),
  } as LzmaOptionsType);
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

/** The option sets each case runs with: defaults, and small reads with a yield callback. */
const profiles: readonly Partial<LzmaOptionsType>[] = [
  {},
  { inputChunkBytes: 97, yield: () => Promise.resolve() },
];

/**
 * The fixtures that the corruption and limit cases use (each framing, matches, dictionary wraps and LZMA2 chunk kinds),
 * with how many corrupt and cut copies each gets. The three large streams take 10 to 50 times as long to decode as the
 * others, so they get fewer copies. The counts keep the Wasm suite inside the 10-minute limit of the shuffled,
 * repeated coverage run in CI, which runs every case three times and once more under coverage.
 */
const copies: Record<string, number> = {
  "alone-overlap": 24,
  "alone-wrap": 6,
  "lzma2-overlap": 24,
  "lzma2-mixed": 6,
  "lzma2-reset-composition": 24,
  "7zip-lzma1": 6,
};

/** The fractions of a full decode's work at which the limit cases stop: seven for small streams, three for large. */
function fractionsOf(name: string): readonly number[] {
  return copies[name]! < 24 ? [0.1, 0.5, 0.999] : [0.001, 0.1, 0.37, 0.5, 0.9, 0.999, 1];
}

/** Registers the LZMA cases for one backend. */
export function lzmaEquivalence(open: () => Native | Promise<Native>): void {
  it("decodes every LZMA fixture with the same bytes, result, work and yields", async () => {
    const native = await open();
    for (const fixture of fixtures.cases) {
      const input = decodeBase64(fixture.packed);
      for (const [index, profile] of profiles.entries()) {
        const options = { ...framing(fixture), ...profile } as LzmaOptionsType;
        const fast = await outcome(input, options, native);
        expect({ name: fixture.name, index, ...fast }).toEqual({
          name: fixture.name,
          index,
          ...await outcome(input, options),
        });
        expect(fast.length).toBe(decodeBase64(fixture.body).length);
        expect(fast.result?.status).toBe("complete");
      }
    }
  });

  it("fails on corrupt and cut LZMA streams with the same error, bytes and work", async () => {
    const native = await open();
    for (const [name, count] of Object.entries(copies)) {
      const fixture = fixtures.cases.find((entry) => entry.name === name)!;
      const input = decodeBase64(fixture.packed);
      // Flip one bit at evenly spaced positions, so the corruption lands in headers, chunk controls, range bytes and
      // the end. Every fourth flip also runs with small reads and a yield callback. Then cut the stream short at evenly
      // spaced lengths.
      const step = Math.max(1, Math.floor(input.length / count));
      for (let at = 0, flip = 0; at < input.length; at += step, flip++) {
        const corrupt = new Uint8Array(input);
        corrupt[at] = corrupt[at]! ^ (1 << (at % 8));
        for (const profile of flip % 4 ? [profiles[0]!] : profiles) {
          const options = { ...framing(fixture), ...profile } as LzmaOptionsType;
          expect({ name, at, ...await outcome(corrupt, options, native) }).toEqual({
            name,
            at,
            ...await outcome(corrupt, options),
          });
        }
      }
      for (
        let length = 0;
        length < input.length;
        length += Math.max(1, Math.floor(input.length / Math.ceil(count * 2 / 3)))
      ) {
        const cut = input.slice(0, length);
        expect({ name, cut: length, ...await outcome(cut, framing(fixture), native) }).toEqual({
          name,
          cut: length,
          ...await outcome(cut, framing(fixture)),
        });
      }
    }
  });

  it("stops at the same step, decision, decoded-byte and output-byte limits as the TypeScript loop", async () => {
    const native = await open();
    for (const name of Object.keys(copies)) {
      const fixture = fixtures.cases.find((entry) => entry.name === name)!;
      const input = decodeBase64(fixture.packed);
      const full = await outcome(input, framing(fixture));
      const { steps, decisions } = full.result!;
      const { decodedBytes, outputBytes } = full.result!.work;
      for (const fraction of fractionsOf(name)) {
        const part = (value: number) => Math.max(1, Math.floor(value * fraction));
        const limits: (() => Partial<LzmaOptionsType>)[] = [
          () => ({ maxSteps: part(steps) }),
          () => ({ maxDecisions: part(decisions) }),
          () => ({ maxDecodedBytes: part(decodedBytes) }),
          () => ({ maxOutputBytes: part(outputBytes) }),
          // A ledger is stateful, so each run gets a fresh one with the same limit.
          () => ({ ledger: createFormatLedger({ maxDecodedBytes: part(decodedBytes) }) }),
        ];
        for (const [index, limit] of limits.entries()) {
          const options = (): LzmaOptionsType => ({ ...framing(fixture), ...limit() }) as LzmaOptionsType;
          expect({ name, fraction, index, ...await outcome(input, options(), native) }).toEqual({
            name,
            fraction,
            index,
            ...await outcome(input, options()),
          });
        }
      }
    }
  });
}
