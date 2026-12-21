/** Measure end-to-end single-member gzip reads with the same producer on both paths. @module */
import { gzipSync } from "node:zlib";
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { decompressGzip } from "#src/codec/gzip.ts";
import { decompressStream } from "#src/codec/native.ts";

const methods = {
  native: (source: ReadableStream<Uint8Array>) => decompressStream(source, "gzip"),
  portable: (source: ReadableStream<Uint8Array>) => decompressGzip(source, {}),
};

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

bench("gzip $bytes bytes $method", function* (state: BenchState<{ bytes: number; method: keyof typeof methods }>) {
  const bytes = Uint8Array.from({ length: state.get("bytes") }, (_, index) => ((index % 29003) * 23) % 251);
  const packed = gzipSync(bytes);
  const decode = methods[state.get("method")];
  yield async () => do_not_optimize(await new Response(decode(stream(packed))).arrayBuffer());
}).args({
  bytes: [60000, 1024 * 1024],
  method: typeof globalThis.DecompressionStream === "function" ? ["native", "portable"] : ["portable"],
});

await report();
