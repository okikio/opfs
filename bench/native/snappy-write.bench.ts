/** Compare complete Snappy writes, including source reads and adaptation, after backend setup. @module */
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openWasm } from "#harness/native.ts";
import { writeSnappy } from "#src/archive/snappy.ts";
import { createByteSource } from "#src/source.ts";
import { snappyWriteCases } from "#tests/fixtures/snappy/cases.ts";
import { backends } from "./backends.ts";

const kernels = await backends({ snappyWrite: true, snappyWriteParallel: true });
const simd = await openWasm("file", "simd");
const byName = new Map<string, typeof kernels[number]>([
  ...kernels.filter((native) => native.backend === "pure" || native.writeSnappyChunk)
    .map((native) => [native.backend, native] as const),
  ["wasm-simd", simd],
]);

const { bytes } = snappyWriteCases().find(({ name }) => name === "mixed")!;
const sources = {
  repeated: createByteSource(bytes.subarray(0, 65536)),
  noise: createByteSource(bytes.subarray(65536, 2 * 65536)),
};

bench("Snappy write / $input / $backend", function* (
  state: BenchState<{ input: keyof typeof sources; backend: string }>,
) {
  const source = sources[state.get("input")];
  const options = { native: byName.get(state.get("backend"))! };
  yield async () => {
    for await (const packet of writeSnappy(source, options)) do_not_optimize(packet);
  };
}).args({ input: ["repeated", "noise"], backend: [...byName.keys()] });

const threaded = new Map(
  kernels.flatMap((native) =>
    native.writeSnappyParallel ? [[native.backend, native.writeSnappyParallel] as const] : []
  ),
);
if (threaded.size) {
  const mixed = new Uint8Array(64 * 65536);
  for (let at = 0; at < mixed.length; at += 2 * 65536) mixed.set(bytes.subarray(0, 2 * 65536), at);
  bench("Snappy buffered write / $backend / $workers lanes", function* (
    state: BenchState<{ backend: (typeof kernels)[number]["backend"]; workers: number }>,
  ) {
    const write = threaded.get(state.get("backend"))!;
    const options = { workers: state.get("workers"), maxOutputBytes: mixed.length + 8 * 64 + 10 };
    yield () => do_not_optimize(write(mixed, options));
  }).args({ backend: [...threaded.keys()], workers: [1, 2, 4] });
}

try {
  await report();
} finally {
  for (const native of [...kernels, simd]) (native as Partial<Disposable>)[Symbol.dispose]?.();
}
