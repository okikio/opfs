/** Measure complete buffered and streaming DEFLATE delivery, including output allocation, with one independent fixture. @module */
import { readFile } from "node:fs/promises";
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openWasm } from "#harness/native.ts";
import { decompressDeflate } from "#src/codec/inflate.ts";
import { decompressStream } from "#src/codec/native.ts";
import { toByteStream } from "#src/stream/source.ts";

const gzip = new Uint8Array(
  await readFile(new URL("../../crates/core/tests/fixtures/deflate/dynamic.gzip", import.meta.url)),
);
const length = 135001;

bench(
  "gzip 135001 bytes through $runtime",
  async function* (state: BenchState<{ runtime: "typescript" | "scalar" | "simd" }>) {
    const runtime = state.get("runtime");
    if (runtime === "typescript") {
      yield async () =>
        do_not_optimize(await new Response(decompressDeflate(toByteStream(gzip), "gzip", {})).arrayBuffer());
    } else {
      using wasm = await openWasm("file", runtime);
      yield () => do_not_optimize(wasm.readDeflate(gzip, "gzip", length));
    }
  },
).args("runtime", ["typescript", "scalar", "simd"]);

bench(
  "gzip 135001 bytes through $variant streaming Wasm",
  async function* (state: BenchState<{ variant: "scalar" | "simd" }>) {
    using native = await openWasm("file", state.get("variant"));
    yield async () =>
      do_not_optimize(
        await new Response(decompressStream(toByteStream(gzip), "gzip", {
          native,
          maxOutputBytes: length,
          outputChunkBytes: 4096,
        })).arrayBuffer(),
      );
  },
).args("variant", ["scalar", "simd"]);

await report();
