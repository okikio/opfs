/** Measure the complete portable writer with the same plaintext under two member sizes. @module */
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { writeLzip } from "#src/archive/lzip.ts";
import { createByteSource } from "#src/source.ts";
import { randomBytes } from "#tests/fixtures/codec.ts";

const size = 1 << 20;
// The repeat corpus models long dictionary matches. Seeded noise pays for literals and buffer growth.
const pattern = new TextEncoder().encode("start offset, length, sequence\n");
const sources = {
  repeated: createByteSource(Uint8Array.from({ length: size }, (_, at) => pattern[at % pattern.length]!)),
  noise: createByteSource(randomBytes(size, 1091)),
};

bench("Lzip write / $input / $memberBytes bytes per member", function* (
  state: BenchState<{ input: keyof typeof sources; memberBytes: number }>,
) {
  const source = sources[state.get("input")];
  const options = { memberBytes: state.get("memberBytes") };
  yield async () => {
    for await (const member of writeLzip(source, options)) do_not_optimize(member);
  };
}).args({ input: ["repeated", "noise"], memberBytes: [1 << 16, 1 << 20] });

await report();
