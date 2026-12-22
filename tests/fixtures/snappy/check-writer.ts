/** Check freshly emitted frames with a separately built libsnappy reader. @module */
import { argv } from "node:process";
import { openAddon } from "#harness/native.ts";
import { Buffer } from "node:buffer";
import { writeSnappy } from "#src/archive/snappy.ts";
import { createByteSource } from "#src/source.ts";
import { command, equal, observe } from "../codec.ts";
import { snappyWriteCases } from "./cases.ts";

const executable = argv[2];
if (!executable) throw new TypeError("Pass the compiled tests/fixtures/snappy/read.c executable.");
const compareRust = argv.includes("--rust");
const compareThreaded = argv.includes("--threaded-addon");
const threaded = compareThreaded ? openAddon().writeSnappyParallel : undefined;
if (compareThreaded && !threaded) throw new Error("Missing threaded Snappy writer in the addon.");
const cases = snappyWriteCases();
const native = new Map<string, Uint8Array>();
if (compareRust) {
  const cargo = command("cargo", [
    "test",
    "--quiet",
    "--locked",
    "-p",
    "opfs-core",
    "--no-default-features",
    "snappy_writer_interop_payloads",
    "--",
    "--ignored",
    "--nocapture",
  ]).toString("utf8");
  for (const match of cargo.matchAll(/^SNAPPY_WRITE ([a-z0-9-]+) (stored|fast) ([0-9a-f]+)\r?$/gmu)) {
    native.set(`${match[1]} ${match[2]}`, Buffer.from(match[3]!, "hex"));
  }
  if (native.size !== 2 * cases.length) throw new Error("Cargo did not emit the full Snappy writer corpus.");
}
for (const { name, bytes } of cases) {
  for (const strategy of ["fast", "stored"] as const) {
    const packets = await Array.fromAsync(writeSnappy(createByteSource(bytes), { strategy }));
    const portable = new Uint8Array(await new Blob(packets).arrayBuffer());
    const key = `${name} ${strategy}`;
    const wire = compareRust ? native.get(key) : portable;
    if (!wire) throw new Error("Missing Rust frame: " + key);
    if (compareRust) equal(wire, portable, key + " portable frame");
    equal(command(executable, [], wire), bytes, key + " reference decode");
    if (threaded) {
      const frames = threaded(bytes, { strategy, workers: 4, maxChunks: packets.length, maxOutputBytes: wire.length });
      equal(frames, portable, key + " native threaded frame");
      equal(command(executable, [], frames), bytes, key + " native threaded reference decode");
    }
    if (wire.length > 10) {
      // A change in the first CRC must fail even when the raw payload is still valid.
      wire[14] = wire[14]! ^ 1;
      if (observe(executable, [], wire).exitCode !== 5) throw new Error("Native reader accepted a damaged CRC.");
    }
  }
}
console.log(
  `libsnappy checked both strategies across all ${cases.length} cases and refused damaged CRCs.`,
  compareRust ? "Cargo and TypeScript emitted identical frames." : "",
  compareThreaded ? "The four-lane addon matched the same frames." : "",
);
