/** Compare complete Snappy writes, including source reads and adaptation, after backend setup. @module */
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openWasm } from "#harness/native.ts";
import { writeSnappy } from "#src/archive/snappy.ts";
import { createByteSource } from "#src/source.ts";
import { snappyWriteCases } from "#tests/fixtures/snappy/cases.ts";
import { backends } from "./backends.ts";

const kernels = await backends({ snappyWrite: true });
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

try {
  await report();
} finally {
  for (const native of [...kernels, simd]) (native as Partial<Disposable>)[Symbol.dispose]?.();
}
