/** Measure portable DEFLATE output and stream overhead without retaining the encoded bytes. @module */
import { bench, do_not_optimize } from "mitata";
import { type BenchState, payload, report } from "#bench/harness/result.ts";
import { encodeDeflate } from "#src/codec/encode.ts";

const repetitive = payload(512 * 1024);
let seed = 0x13579bdf;
const entropy = Uint8Array.from({ length: repetitive.length }, () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed & 255;
});

bench(
  "$strategy $format 512 KiB $workload through a TypeScript transform (input chunks: $chunkBytes B)",
  function* (
    state: BenchState<
      {
        format: "gzip" | "deflate" | "deflate-raw";
        chunkBytes: number;
        strategy: "fixed" | "stored";
        workload: "repetitive" | "high entropy";
      }
    >,
  ) {
    const format = state.get("format");
    const strategy = state.get("strategy");
    const bytes = state.get("workload") === "repetitive" ? repetitive : entropy;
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
      await input.pipeThrough(encodeDeflate(format, strategy)).pipeTo(
        new WritableStream({
          write: (chunk) => {
            written += chunk.length;
          },
        }),
      );
      do_not_optimize(written);
    };
  },
).args({
  format: ["gzip", "deflate", "deflate-raw"],
  chunkBytes: [1024, 65536],
  strategy: ["stored", "fixed"],
  workload: ["repetitive", "high entropy"],
});

await report();
