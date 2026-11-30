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
 * Every lane checks its bytes against the fixture's decoded body before timing. Read MiB/s from the decoded size and
 * the reported time. See `backends.ts` for which lanes load.
 */
import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import { createLzmaDecoder, type LzmaOptionsType } from "../../src/codec/lzma/mod.ts";
import type { Native } from "../../src/native/types.ts";
import { createBlobSource } from "../../src/source.ts";
import fixtures from "../../tests/fixtures/lzma/independent.json" with { type: "json" };
import { report } from "../harness/result.ts";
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

/** Decodes the whole stream and returns the decoded bytes, or only their count when `keep` is false. */
async function decode(fixture: FixtureType, packed: Uint8Array, native: Native, keep: boolean) {
  const decoder = createLzmaDecoder(createBlobSource(new Blob([packed as Uint8Array<ArrayBuffer>])), {
    ...framing(fixture),
    native,
  } as LzmaOptionsType);
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of decoder.stream) {
    size += part.length;
    if (keep) parts.push(part);
  }
  await decoder.finished;
  if (!keep) return size;
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const kernels = await backends();
for (const name of ["alone-wrap", "lzma2-mixed", "lzma2-continuation"] as const) {
  const fixture = fixtures.cases.find((entry) => entry.name === name)!;
  const packed = decodeBase64(fixture.packed);
  const body = decodeBase64(fixture.body);
  for (const native of kernels) {
    const bytes = await decode(fixture, packed, native, true) as Uint8Array;
    if (bytes.length !== body.length || bytes.some((value, index) => value !== body[index])) {
      throw new Error(`${native.backend} decoded ${name} differently from the fixture body.`);
    }
    bench(
      `lzma/${name} ${body.length}B ${native.backend}`,
      async () => do_not_optimize(await decode(fixture, packed, native, false)),
    );
  }
}
await report();
for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
