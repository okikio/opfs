/** Measure BZh1 block transforms, framing, and bounded output on the portable writer. */
import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import { createBzipEncoder } from "#src/codec/bzip/mod.ts";
import { createByteSource } from "#src/source.ts";
import corpus from "#tests/fixtures/bzip/independent.json" with { type: "json" };
import { type BenchState, report } from "#bench/harness/result.ts";

const names = ["multiblock", "run-boundaries", "long-run"] as const;
bench("bzip write / $input", function* (state: BenchState<{ input: typeof names[number] }>) {
  const input = corpus.fixtures.find(({ name }) => name === state.get("input"))!;
  const source = createByteSource(decodeBase64(input.body));
  yield async () => {
    const encoder = createBzipEncoder(source);
    for await (const chunk of encoder.stream) do_not_optimize(chunk);
    do_not_optimize(await encoder.finished);
  };
}).args({ input: [...names] });

await report();
