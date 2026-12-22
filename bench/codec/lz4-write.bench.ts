import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import { createLz4Encoder } from "#src/codec/lz4/mod.ts";
import type { Lz4EncoderOptionsType } from "#src/codec/lz4/mod.ts";
import corpus from "#tests/fixtures/lz4/independent.json" with { type: "json" };
import { type BenchState, report } from "../harness/result.ts";

const strategies = ["stored", "fast"] as const;
type Strategy = NonNullable<Lz4EncoderOptionsType["strategy"]>;

// Both cases include framing and checksums. The stored path measures the cost before match search,
// and the two independently sourced payloads expose different compression opportunities.
for (const profile of ["overlap", "raw"] as const) {
  const fixture = corpus.frames[profile];
  const input = new Blob([decodeBase64(fixture.body)]);
  bench(
    `lz4 write ${profile} ${input.size}B strategy=$strategy`,
    function* (state: BenchState<{ strategy: Strategy }>) {
      const strategy = state.get("strategy");
      yield async () => {
        const encoder = createLz4Encoder(input.stream(), { strategy, maxInputChunkBytes: input.size });
        for await (const part of encoder.stream) do_not_optimize(part);
        do_not_optimize(await encoder.finished);
      };
    },
  ).args({ strategy: [...strategies] });
}
await report();
