/** Measure complete in-browser Lzip writes, including shared arena and Worker teardown. @module */
import { bench, do_not_optimize, run } from "mitata";
import type { BenchState } from "#bench/harness/result.ts";
import { writeLzip, writeLzipWorkers } from "#src/archive/lzip/mod.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { compileEmbeddedSharedWasm, writeSharedLzip } from "#src/native/shared.ts";
import { createByteSource } from "#src/source.ts";

export async function measureLzip() {
  const memberBytes = 1 << 20;
  const size = 4 * memberBytes;
  // A seeded literal-heavy source exposes the cost of distributing real
  // member work across lanes without putting data creation in the samples.
  let seed = 1091;
  const source = createByteSource(Uint8Array.from({ length: size }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  }));
  using native = await createRawEmbeddedWasmNative("simd");
  const module = await compileEmbeddedSharedWasm("simd", "inline");
  const createWorker = () => new Worker("/tests/browser/fixtures/shared-lzip-write.worker.ts", { type: "module" });
  const createPrivateWorker = () =>
    new Worker("/tests/browser/fixtures/lzip-write.worker.ts?variant=simd&delivery=inline", { type: "module" });
  const pool = { memberBytes, createWorker: createPrivateWorker, workers: 4 };
  const variants = {
    portable: () => writeLzip(source, { memberBytes }),
    private: () => writeLzip(source, { memberBytes, native }),
    portableTransfer: () => writeLzipWorkers(source, { ...pool, backend: "portable", transport: "transfer" }),
    portableShared: () => writeLzipWorkers(source, { ...pool, backend: "portable", transport: "shared" }),
    wasmTransfer: () => writeLzipWorkers(source, { ...pool, backend: "wasm", transport: "transfer" }),
    wasmShared: () => writeLzipWorkers(source, { ...pool, backend: "wasm", transport: "shared" }),
    shared1: () => writeSharedLzip(source, { module, memberBytes, createWorker, workers: 1 }),
    shared2: () => writeSharedLzip(source, { module, memberBytes, createWorker, workers: 2 }),
    shared4: () => writeSharedLzip(source, { module, memberBytes, createWorker, workers: 4 }),
  };
  bench("Lzip write / $backend", function* (state: BenchState<{ backend: keyof typeof variants }>) {
    const write = variants[state.get("backend")];
    yield async () => {
      for await (const member of write()) do_not_optimize(member);
    };
  }).args({ backend: Object.keys(variants) });
  const { benchmarks, context } = await run({ format: "quiet", throw: true });
  return {
    bytes: size,
    memberBytes,
    runtime: context.runtime,
    samples: benchmarks.flatMap(({ runs }) =>
      runs.flatMap(({ name, stats }) =>
        stats ? [{ name, samples: stats.samples.length, p50Ms: stats.p50 / 1e6, p75Ms: stats.p75 / 1e6 }] : []
      )
    ),
  };
}
