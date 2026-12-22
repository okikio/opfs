/** Measure the complete native buffered read, including admission, checksums, allocation and joining. @module */
import { readFile } from "node:fs/promises";
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openAddon } from "#harness/native.ts";

const native = openAddon();
const read = native.readSnappyParallel?.bind(native);
if (!read) throw new Error("Build the Node-API addon with threads before measuring native Snappy.");

const frame = await readFile(new URL("../../crates/core/tests/fixtures/snappy/libsnappy.sz", import.meta.url));
const decodedFrameBytes = 65545;
const mixed = new Uint8Array(frame.length * 64);
for (let offset = 0; offset < mixed.length; offset += frame.length) mixed.set(frame, offset);

bench("Snappy native / $frames fixture copies / $workers lanes", function* (
  state: BenchState<{ frames: number; workers: number }>,
) {
  const frames = state.get("frames");
  const wire = frames === 1 ? frame : mixed;
  const options = {
    workers: state.get("workers"),
    maxOutputBytes: decodedFrameBytes * frames,
    maxChunks: 6 * frames,
  };
  yield () => do_not_optimize(read(wire, options));
}).args({ frames: [1, 64], workers: [1, 2, 4] });

await report();
