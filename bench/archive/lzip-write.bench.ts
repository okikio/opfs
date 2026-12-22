/** Compare complete Lzip writes after setup, including source reads and backend copies. @module */
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { backends } from "#bench/native/backends.ts";
import { openWasm } from "#harness/native.ts";
import { writeLzip, writeLzipBuffered } from "#src/archive/lzip/mod.ts";
import { createByteSource } from "#src/source.ts";
import { randomBytes } from "#tests/fixtures/codec.ts";

const size = 1 << 20;
// The repeat corpus models long dictionary matches. Seeded noise pays for literals and buffer growth.
const pattern = new TextEncoder().encode("start offset, length, sequence\n");
const sources = {
  repeated: createByteSource(Uint8Array.from({ length: size }, (_, at) => pattern[at % pattern.length]!)),
  noise: createByteSource(randomBytes(size, 1091)),
};

const kernels = await backends({ lzipWrite: true, lzipWriteParallel: true });
using simd = await openWasm("file", "simd");
const byName = new Map([
  ...kernels.filter((native) => native.backend === "pure" || native.writeLzipMember)
    .map((native) => [native.backend === "wasm" ? "wasm-scalar" : native.backend, native] as const),
  ["wasm-simd", simd] as const,
]);

bench("Lzip write / $input / $memberBytes bytes per member / $backend", function* (
  state: BenchState<{ input: keyof typeof sources; memberBytes: number; backend: string }>,
) {
  const source = sources[state.get("input")];
  const options = { memberBytes: state.get("memberBytes"), native: byName.get(state.get("backend"))! };
  yield async () => {
    for await (const member of writeLzip(source, options)) do_not_optimize(member);
  };
}).args({ input: ["repeated", "noise"], memberBytes: [1 << 16, 1 << 20], backend: [...byName.keys()] });

const parallel = new Map(
  kernels.filter((native) => native.writeLzipParallel).map((native) => [native.backend, native]),
);
if (parallel.size) {
  const archive = randomBytes(4 << 20, 1091);
  bench("Lzip buffered write / $backend / $workers native lanes", function* (
    state: BenchState<{ backend: (typeof kernels)[number]["backend"]; workers: number }>,
  ) {
    const native = parallel.get(state.get("backend"))!;
    const workers = state.get("workers");
    yield async () => do_not_optimize(await writeLzipBuffered(archive, { native, workers }));
  }).args({ backend: [...parallel.keys()], workers: [1, 2, 4] });
}

try {
  await report();
} finally {
  for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
}
