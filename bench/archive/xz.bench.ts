/** Measures indexed XZ open, whole-stream reads, and selected-block costs. @module */
import { decodeBase64 } from "@std/encoding/base64";
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openXz } from "#src/archive/xz/mod.ts";
import { createBlobSource } from "#src/source.ts";
import fixtures from "#tests/fixtures/xz/independent.json" with { type: "json" };

const multiblock = ["crc32-blocks", "crc64-default-threaded"] as const;
const names = [...multiblock, "none-literal"] as const;
type FixtureName = typeof names[number];
type RangeMode = "copy" | "prefix" | "verified";

// Keep one index for warm samples while each read retains the normal per-call
// limits. These lifetime limits accommodate Mitata's repeated sampling.
const samplingLimits = {
  maxSourceBytes: 64 * 1024 ** 3,
  maxDecodedBytes: 64 * 1024 ** 3,
  maxOutputBytes: 1024 ** 3,
  maxRequests: 10_000_000,
};

function input(name: FixtureName) {
  const fixture = fixtures.cases.find((item) => item.name === name)!;
  const source = createBlobSource(new Blob([new Uint8Array(decodeBase64(fixture.archive))]));
  return { fixture, source };
}

bench("XZ $fixture cold metadata", function* (state: BenchState<{ fixture: FixtureName }>) {
  const { source } = input(state.get("fixture"));
  yield async () => do_not_optimize(await openXz(source));
}).args("fixture", [...names]);

bench("XZ $fixture warm whole stream", async function* (state: BenchState<{ fixture: FixtureName }>) {
  const { source } = input(state.get("fixture"));
  const archive = await openXz(source, samplingLimits);
  yield async () => do_not_optimize(await archive.read());
}).args("fixture", [...names]);

function select(late: boolean) {
  return async function* (state: BenchState<{ fixture: FixtureName; mode: RangeMode }>) {
    const { fixture, source } = input(state.get("fixture"));
    const archive = await openXz(source, samplingLimits);
    const offset = late ? archive.blocks[1]!.decodedOffset + 17 : 0;
    const mode = state.get("mode");
    if (mode === "copy") {
      // A pre-decoded Blob measures the cost of copying the selected bytes.
      const decoded = new Blob([new Uint8Array(decodeBase64(fixture.body))]);
      yield async () => do_not_optimize(await decoded.slice(offset, offset + 3).arrayBuffer());
    } else {
      const options = { offset, length: 3, verify: mode === "verified" };
      yield async () => do_not_optimize(await archive.read(options));
    }
  };
}

// The CRC32 and CRC64 inputs came from different encoder settings. This
// matrix compares complete read behavior and cannot isolate checksum CPU cost.
const mode: RangeMode[] = ["copy", "prefix", "verified"];
bench("XZ $fixture first block $mode", select(false)).args({ fixture: [...names], mode });
bench("XZ $fixture later block $mode", select(true)).args({ fixture: [...multiblock], mode });

await report();
