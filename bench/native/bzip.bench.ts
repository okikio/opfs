/**
 * Compare the TypeScript BZip2 cursor, its block kernels and whole-member Rust sessions.
 *
 * Each lane decodes the same bzip2 streams through `createBzipDecoder`, so the time includes the headers, the
 * selectors, the code lengths, the work ledger and the output chunks that every backend shares. Three streams cover
 * the shapes that matter:
 *
 * - `multiblock`: 210,000 random bytes at level 1, spanning several blocks of mostly MTF symbols.
 * - `run-boundaries`: 58,048 bytes of runs around the RLE1 and RUNA/RUNB limits.
 * - `long-run`: 2,000,000 equal bytes, so a few symbols that expand into long runs and long replays.
 *
 * The native test family checks the decoded bytes separately. See `backends.ts` for which lanes load.
 */
import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import { createBzipDecoder } from "#src/codec/bzip/mod.ts";
import type { Native } from "#src/native/types.ts";
import { createBlobSource } from "#src/source.ts";
import fixture from "#tests/fixtures/bzip/independent.json" with { type: "json" };
import { type BenchState, report } from "#bench/harness/result.ts";
import { backends } from "./backends.ts";

/** Drains the decoded output and returns its size without retaining chunks. */
async function decode(packed: Uint8Array, native: Native, streamBackend: "portable" | "native"): Promise<number> {
  const decoder = createBzipDecoder(createBlobSource(new Blob([packed as Uint8Array<ArrayBuffer>])), {
    native,
    streamBackend,
    maxDecodedBytes: 64 * 1024 * 1024,
  });
  let size = 0;
  for await (const part of decoder.stream) size += part.length;
  await decoder.finished;
  return size;
}

const kernels = await backends({ bzipStream: true, bzipParallel: true });
const byName = new Map(kernels.map((native) => [native.backend, native]));
const names = ["multiblock", "run-boundaries", "long-run"] as const;

bench("bzip/$name $backend", function* (state: BenchState<{ name: typeof names[number]; backend: Native["backend"] }>) {
  const name = state.get("name");
  const native = byName.get(state.get("backend"))!;
  const packed = decodeBase64(fixture.fixtures.find((entry) => entry.name === name)!.packed);
  yield async () => do_not_optimize(await decode(packed, native, "portable"));
}).args({ name: [...names], backend: [...byName.keys()] });

const streams = kernels.filter(({ createBzipStreamSession }) => createBzipStreamSession !== undefined);
bench("bzip native stream / $name $backend", function* (
  state: BenchState<{ name: typeof names[number]; backend: Native["backend"] }>,
) {
  const native = byName.get(state.get("backend"))!;
  const packed = decodeBase64(fixture.fixtures.find((entry) => entry.name === state.get("name"))!.packed);
  yield async () => do_not_optimize(await decode(packed, native, "native"));
}).args({ name: [...names], backend: streams.map(({ backend }) => backend) });

const pools = kernels.filter(({ readBzipParallel }) => readBzipParallel !== undefined);
if (pools.length) {
  const { packed, body } = fixture.fixtures.find(({ name }) => name === "multiblock")!;
  const wire = decodeBase64(packed);
  const capacity = decodeBase64(body).length;
  bench("bzip buffered replay / $backend $workers", function* (
    state: BenchState<{ backend: Native["backend"]; workers: number }>,
  ) {
    const read = byName.get(state.get("backend"))!.readBzipParallel!;
    const workers = state.get("workers");
    yield () => do_not_optimize(read(wire, capacity, { workers }));
  }).args({ backend: pools.map(({ backend }) => backend), workers: [1, 2, 4] });
}

try {
  await report();
} finally {
  for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
}
