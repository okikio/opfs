/** Times a buffered index open and range read over the same three-block XZ fixture. @module */
import { bench, do_not_optimize, group } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openWasm, wasmVariants } from "#harness/native.ts";
import { close } from "#src/close.ts";
import { xzFixture } from "#harness/xz.ts";
import { openXz } from "#src/archive/xz/mod.ts";
import { createByteSource } from "#src/source.ts";

const source = await xzFixture();
const offset = 4000;
const lengths = [96, 4600];

const resources: Disposable[] = [];
const cleanup = () => close(resources.toReversed().map((resource) => () => resource[Symbol.dispose]()));

try {
  group("XZ buffered open and read", () => {
    bench("TypeScript $length bytes", function* (state: BenchState<{ length: number }>) {
      const length = state.get("length");
      yield async () => {
        const archive = await openXz(createByteSource(source));
        do_not_optimize((await archive.read({ offset, length })).bytes);
      };
    }).args("length", lengths);
    bench("Wasm $variant $length bytes", async function* (
      state: BenchState<{ variant: typeof wasmVariants[number]; length: number }>,
    ) {
      const length = state.get("length");
      const native = await openWasm("file", state.get("variant"));
      resources.push(native);
      yield () => do_not_optimize(native.readXz(source, offset, length));
    }).args({ variant: wasmVariants, length: lengths });
  });

  await report();
} catch (reason) {
  await close([cleanup], [reason]);
  throw reason;
}
await cleanup();
