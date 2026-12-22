/** Measure the portable writer from a stable plaintext range through emitted wire packets. @module */
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { writeSnappy } from "#src/archive/snappy.ts";
import { createByteSource } from "#src/source.ts";
import { snappyWriteCases } from "../../tests/fixtures/snappy/cases.ts";

const { bytes } = snappyWriteCases().find(({ name }) => name === "mixed")!;
const input = {
  repeated: createByteSource(bytes.subarray(0, 65536)),
  noise: createByteSource(bytes.subarray(65536, 2 * 65536)),
  mixed: createByteSource(bytes),
};

bench("Snappy write / $input / $strategy", function* (
  state: BenchState<{ input: keyof typeof input; strategy: "fast" | "stored" }>,
) {
  const source = input[state.get("input")];
  const options = { strategy: state.get("strategy") };
  yield async () => {
    for await (const packet of writeSnappy(source, options)) do_not_optimize(packet);
  };
}).args({ input: ["repeated", "noise", "mixed"], strategy: ["fast", "stored"] });

await report();
