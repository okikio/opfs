/**
 * Drain complete BZh1 streams from the same stable sources on the portable and loaded native writers.
 * Fixture decoding and addon loading are outside timing. Writer setup, output and release are inside it.
 */
import { bench, do_not_optimize } from "mitata";
import { env } from "node:process";
import { decodeBase64 } from "@std/encoding/base64";
import { type BzipEncoderOptionsType, createBzipEncoder } from "#src/codec/bzip/mod.ts";
import type { Native, WriteBzipParallel } from "#src/native/types.ts";
import { createByteSource } from "#src/source.ts";
import corpus from "#tests/fixtures/bzip/independent.json" with { type: "json" };
import { type BenchState, report } from "#bench/harness/result.ts";
import { backends } from "../native/backends.ts";

const names = ["multiblock", "run-boundaries", "long-run"] as const;
const kernels = env.BENCH_NATIVE === "1"
  ? await backends({ bzipWrite: true, bzipWriteParallel: true, bzipWriteThreaded: true })
  : [];
const writers = new Map<string, BzipEncoderOptionsType>([["portable", {}]]);
for (const native of kernels) {
  if (native.createBzipWriter) writers.set(native.backend, { encoderBackend: "native", native });
}

bench("bzip write / $input $backend", function* (state: BenchState<{ input: typeof names[number]; backend: string }>) {
  const input = corpus.fixtures.find(({ name }) => name === state.get("input"))!;
  const source = createByteSource(decodeBase64(input.body));
  const options = writers.get(state.get("backend"))!;
  yield async () => {
    const encoder = createBzipEncoder(source, options);
    for await (const chunk of encoder.stream) do_not_optimize(chunk);
    do_not_optimize(await encoder.finished);
  };
}).args({ input: [...names], backend: [...writers.keys()] });

// Measure the same buffered fixture across lane counts. The call includes
// destination allocation and result publication through the selected binding.
const buffered = new Map<string, WriteBzipParallel>(
  kernels.flatMap((native) => native.writeBzipParallel ? [[native.backend, native.writeBzipParallel] as const] : []),
);
if (buffered.size) {
  const input = decodeBase64(corpus.fixtures.find(({ name }) => name === "multiblock")!.body);
  const capacity = input.length * 2;
  bench("bzip buffered write / $backend $workers", function* (state: BenchState<{ backend: string; workers: number }>) {
    const write = buffered.get(state.get("backend"))!;
    const workers = state.get("workers");
    yield () => do_not_optimize(write(input, capacity, { workers, maxMemoryBytes: 16 * 1024 * 1024 }));
  }).args({ backend: [...buffered.keys()], workers: [1, 2, 4] });
}

const threaded = new Map(
  kernels.filter((native) => native.createBzipThreadedWriter).map((native) => [native.backend, native]),
);
if (threaded.size) {
  const source = createByteSource(decodeBase64(corpus.fixtures.find(({ name }) => name === "multiblock")!.body));
  bench("bzip threaded stream / $backend $workers", function* (
    state: BenchState<{ backend: Native["backend"]; workers: number }>,
  ) {
    const native = threaded.get(state.get("backend"))!;
    const workers = state.get("workers");
    yield async () => {
      const encoder = createBzipEncoder(source, {
        encoderBackend: "native",
        native,
        nativeWorkers: workers,
        maxMemoryBytes: 16 * 1024 * 1024,
      });
      for await (const chunk of encoder.stream) do_not_optimize(chunk);
      do_not_optimize(await encoder.finished);
    };
  }).args({ backend: [...threaded.keys()], workers: [1, 4] });
}

try {
  await report();
} finally {
  for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
}
