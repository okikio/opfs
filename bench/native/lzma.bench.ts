/**
 * Question: how much faster does the LZMA decoder run with the Wasm, Node-API and C ABI kernels than with its
 * TypeScript loop?
 *
 * Each lane decodes the same streams through `createLzmaDecoder`, so the time includes the headers, the LZMA2 chunk
 * headers, the source reads, the work ledger and the output quanta that every backend shares. Three streams cover the
 * shapes that matter:
 *
 * - `alone-wrap`: a 195,117-byte `.lzma` stream whose matches wrap the dictionary, mostly literals.
 * - `lzma2-mixed`: 2,297,152 bytes of raw LZMA2 with compressed and stored chunks.
 * - `lzma2-continuation`: 2,400,000 bytes of raw LZMA2 that is almost all long matches.
 *
 * The native test family checks the decoded bytes separately. See `backends.ts` for which lanes load.
 */
import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import { createLzmaDecoder, type LzmaOptionsType } from "#src/codec/lzma/mod.ts";
import type { Native } from "#src/native/types.ts";
import { createBlobSource } from "#src/source.ts";
import fixtures from "#tests/fixtures/lzma/independent.json" with { type: "json" };
import { type BenchState, report } from "#bench/harness/result.ts";
import { backends } from "./backends.ts";

type FixtureType = typeof fixtures.cases[number];

/** The framing options of one fixture. */
function framing(fixture: FixtureType): LzmaOptionsType {
  if (fixture.profile === "alone") return { format: "alone" };
  return {
    format: "raw-lzma2",
    dictionary: fixture.dictionary!,
    ...(fixture.size === undefined ? {} : { size: fixture.size }),
  };
}

/** Drains the decoded output and returns its size without retaining chunks. */
async function decode(fixture: FixtureType, packed: Uint8Array, native: Native): Promise<number> {
  const decoder = createLzmaDecoder(createBlobSource(new Blob([packed as Uint8Array<ArrayBuffer>])), {
    ...framing(fixture),
    native,
  } as LzmaOptionsType);
  let size = 0;
  for await (const part of decoder.stream) size += part.length;
  await decoder.finished;
  return size;
}

const kernels = await backends();
const byName = new Map(kernels.map((native) => [native.backend, native]));
const names = ["alone-wrap", "lzma2-mixed", "lzma2-continuation"] as const;

bench("lzma/$name $backend", function* (state: BenchState<{ name: typeof names[number]; backend: Native["backend"] }>) {
  const name = state.get("name");
  const native = byName.get(state.get("backend"))!;
  const fixture = fixtures.cases.find((entry) => entry.name === name)!;
  const packed = decodeBase64(fixture.packed);
  yield async () => do_not_optimize(await decode(fixture, packed, native));
}).args({ name: [...names], backend: [...byName.keys()] });

try {
  await report();
} finally {
  for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
}
