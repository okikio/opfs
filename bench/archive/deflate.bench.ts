/** Measure end-to-end DEFLATE reads with the same producer on both paths. @module */
import { deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { decompressDeflate } from "#src/codec/inflate.ts";
import { decompressStream } from "#src/codec/native.ts";

const encoders = { gzip: gzipSync, deflate: deflateSync, "deflate-raw": deflateRawSync };
type Format = keyof typeof encoders;

/** A fresh stream per sample lets both readers see the same input and observe EOF. */
function stream(packed: Uint8Array): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === packed.length) return controller.close();
      const end = Math.min(offset + 4096, packed.length);
      controller.enqueue(packed.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

bench(
  "$format $bytes bytes $method",
  function* (state: BenchState<{ bytes: number; format: Format; method: "native" | "portable" }>) {
    const bytes = Uint8Array.from({ length: state.get("bytes") }, (_, index) => ((index % 29003) * 23) % 251);
    const format = state.get("format");
    const packed = encoders[format](bytes);
    const decode = state.get("method") === "native" ? decompressStream : decompressDeflate;
    yield async () => do_not_optimize(await new Response(decode(stream(packed), format, {})).arrayBuffer());
  },
).args({
  bytes: [60000, 1024 * 1024],
  format: ["gzip", "deflate", "deflate-raw"],
  method: typeof globalThis.DecompressionStream === "function" ? ["native", "portable"] : ["portable"],
});

await report();
