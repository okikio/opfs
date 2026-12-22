/** Measure whole blocks, including source windows and owned output copies. @module */
import { decodeBase64 } from "@std/encoding/base64";
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { decodeLzo1x, encodeLzo1x } from "#src/codec/lzo.ts";
import { createByteSource } from "#src/source.ts";
import { lzoCases } from "#tests/fixtures/lzo/cases.ts";
import liblzo from "#tests/fixtures/lzo/liblzo2.json" with { type: "json" };

const cases = lzoCases();
const sources = {
  literal: createByteSource(decodeBase64(liblzo.literal)),
  repeated: createByteSource(decodeBase64(liblzo.repeated)),
  distant: createByteSource(decodeBase64(liblzo.distant)),
};
type InputType = keyof typeof sources;

bench("LZO1X decode / $input", function* (state: BenchState<{ input: InputType }>) {
  const source = sources[state.get("input")];
  yield async () => do_not_optimize(await decodeLzo1x(source));
}).args({ input: Object.keys(sources) });

bench("LZO1X encode / $input", function* (state: BenchState<{ input: InputType }>) {
  const { input } = cases[state.get("input")];
  yield () => do_not_optimize(encodeLzo1x(input));
}).args({ input: Object.keys(sources) });

await report();
