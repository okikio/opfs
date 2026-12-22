/** Check freshly emitted frames with a separately built libsnappy reader. @module */
import { argv } from "node:process";
import { writeSnappy } from "#src/archive/snappy.ts";
import { createByteSource } from "#src/source.ts";
import { command, equal, observe } from "../codec.ts";
import { snappyWriteCases } from "./cases.ts";

const executable = argv[2];
if (!executable) throw new TypeError("Pass the compiled tests/fixtures/snappy/read.c executable.");
for (const { name, bytes } of snappyWriteCases()) {
  for (const strategy of ["fast", "stored"] as const) {
    const packets = await Array.fromAsync(writeSnappy(createByteSource(bytes), { strategy }));
    const wire = new Uint8Array(await new Blob(packets).arrayBuffer());
    equal(command(executable, [], wire), bytes, `${name} ${strategy}`);
    if (wire.length > 10) {
      // A change in the first CRC must fail even when the raw payload is still valid.
      wire[14] = wire[14]! ^ 1;
      if (observe(executable, [], wire).exitCode !== 5) throw new Error("Native reader accepted a damaged CRC.");
    }
  }
}
console.log("libsnappy checked both strategies across all writer cases and refused damaged CRCs.");
