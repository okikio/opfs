/**
 * Question: how much faster does the BZip2 decoder run with the Wasm, Node-API and C ABI block kernels than with its
 * TypeScript loops?
 *
 * Each lane decodes the same bzip2 streams through `createBzipDecoder`, so the time includes the headers, the
 * selectors, the code lengths, the work ledger and the output chunks that every backend shares. Three streams cover
 * the shapes that matter:
 *
 * - `multiblock`: 210,000 random bytes at level 1, so two blocks of mostly MTF symbols.
 * - `run-boundaries`: 58,048 bytes of runs around the RLE1 and RUNA/RUNB limits.
 * - `long-run`: 2,000,000 equal bytes, so a few symbols that expand into long runs and long replays.
 *
 * Every lane checks its bytes against the fixture's decoded body before timing. Read MiB/s from the decoded size and
 * the reported time. See `backends.ts` for which lanes load.
 */
import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import { createBzipDecoder } from "../../src/codec/bzip/mod.ts";
import type { Native } from "../../src/native/types.ts";
import { createBlobSource } from "../../src/source.ts";
import fixture from "../../tests/fixtures/bzip/independent.json" with { type: "json" };
import { report } from "../harness/result.ts";
import { backends } from "./backends.ts";

/** Decodes the whole stream and returns the decoded bytes, or only their count when `keep` is false. */
async function decode(packed: Uint8Array, native: Native, keep: boolean): Promise<Uint8Array | number> {
  const decoder = createBzipDecoder(createBlobSource(new Blob([packed as Uint8Array<ArrayBuffer>])), {
    native,
    maxDecodedBytes: 64 * 1024 * 1024,
  });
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
for (const name of ["multiblock", "run-boundaries", "long-run"] as const) {
  const vector = fixture.fixtures.find((entry) => entry.name === name)!;
  const packed = decodeBase64(vector.packed);
  const body = decodeBase64(vector.body);
  for (const native of kernels) {
    const bytes = await decode(packed, native, true) as Uint8Array;
    if (bytes.length !== body.length || bytes.some((value, index) => value !== body[index])) {
      throw new Error(`${native.backend} decoded ${name} differently from the fixture body.`);
    }
    bench(
      `bzip/${name} ${body.length}B ${native.backend}`,
      async () => do_not_optimize(await decode(packed, native, false)),
    );
  }
}
await report();
for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
