import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import { createLegacyLz4Encoder, createLz4Encoder } from "#src/codec/lz4/mod.ts";
import type { Lz4EncoderOptionsType } from "#src/codec/lz4/mod.ts";
import dictionaries from "#tests/fixtures/lz4/dictionary.json" with { type: "json" };
import corpus from "#tests/fixtures/lz4/independent.json" with { type: "json" };
import { linkedWritePlain } from "#tests/harness/lz4-linked-write.ts";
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
// Compare the same source with and without external history. The timed path includes the preset
// snapshot, match table seeding, checksum work, and collection of all emitted chunks.
const preset = { bytes: decodeBase64(dictionaries.dictionary), id: dictionaries.id };
const sample = decodeBase64(dictionaries.plain);
let random = 0x41c6925b;
const window = Uint8Array.from({ length: 65536 }, () => {
  random ^= random << 13;
  random ^= random >>> 17;
  random ^= random << 5;
  return random & 255;
});
window.set(preset.bytes, window.length - preset.bytes.length);
for (const length of [sample.length, 4 * 65536 + sample.length]) {
  const input = new Blob([Uint8Array.from({ length }, (_, i) => sample[i % sample.length]!)]);
  bench(
    `lz4 write dictionary corpus ${input.size}B preset=$preset`,
    function* (state: BenchState<{ preset: "absent" | "fixture" | "window" }>) {
      const selected = state.get("preset");
      const dictionary = selected === "absent" ? {} : {
        dictionary: selected === "fixture" ? preset : { ...preset, bytes: window },
      };
      yield async () => {
        const encoder = createLz4Encoder(input.stream(), { ...dictionary, maxInputChunkBytes: input.size });
        for await (const part of encoder.stream) do_not_optimize(part);
        do_not_optimize(await encoder.finished);
      };
    },
  ).args({ preset: ["absent", "fixture", "window"] });
}

const linkedInput = new Blob([linkedWritePlain()]);
bench(
  `lz4 write repeated block boundaries ${linkedInput.size}B mode=$mode`,
  function* (state: BenchState<{ mode: "independent" | "linked" }>) {
    const blockMode = state.get("mode");
    yield async () => {
      const encoder = createLz4Encoder(linkedInput.stream(), { blockMode, maxInputChunkBytes: linkedInput.size });
      for await (const part of encoder.stream) do_not_optimize(part);
      do_not_optimize(await encoder.finished);
    };
  },
).args({ mode: ["independent", "linked"] });

const legacyInput = new Blob([new Uint8Array(8 * 1024 * 1024 + 17).fill(77)]);
bench(`lz4 legacy write ${legacyInput.size}B`, async () => {
  const writer = createLegacyLz4Encoder(legacyInput.stream(), { maxInputChunkBytes: legacyInput.size });
  for await (const part of writer.stream) do_not_optimize(part);
  do_not_optimize(await writer.finished);
});

await report();
