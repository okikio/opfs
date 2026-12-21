/** Measure portable stored-block output and stream overhead without retaining the encoded bytes. @module */
import { bench, do_not_optimize } from "mitata";
import { type BenchState, payload, report } from "#bench/harness/result.ts";
import { encodeDeflate } from "#src/codec/encode.ts";

const bytes = payload(512 * 1024);

bench(
  "stored $format 512 KiB through a TypeScript transform (input chunks: $chunkBytes B)",
  function* (state: BenchState<{ format: "gzip" | "deflate" | "deflate-raw"; chunkBytes: number }>) {
    const format = state.get("format");
    const quantum = state.get("chunkBytes");
    yield async () => {
      let offset = 0;
      let written = 0;
      const input = new ReadableStream({
        pull(output) {
          if (offset === bytes.length) return output.close();
          const end = Math.min(bytes.length, offset + quantum);
          output.enqueue(bytes.subarray(offset, end));
          offset = end;
        },
      }, { highWaterMark: 0 });
      await input.pipeThrough(encodeDeflate(format)).pipeTo(
        new WritableStream({
          write: (chunk) => {
            written += chunk.length;
          },
        }),
      );
      do_not_optimize(written);
    };
  },
).args({ format: ["gzip", "deflate", "deflate-raw"], chunkBytes: [1024, 65536] });

await report();
