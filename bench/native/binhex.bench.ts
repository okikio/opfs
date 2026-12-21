/** Times verified BinHex resource fork reads with setup outside sampling. @module */
import { readFile } from "node:fs/promises";
import { env } from "node:process";
import { bench, do_not_optimize, group } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openAddon, openWasm, wasmVariants } from "#harness/native.ts";
import { openBinHex } from "#src/archive/binhex/mod.ts";
import { close } from "#src/close.ts";
import { createByteSource } from "#src/source.ts";

const input = await readFile(new URL("../../crates/core/tests/fixtures/binhex/runs.hqx", import.meta.url));
const offset = 11;
const lengths = [32, 499];
const addon = env.BENCH_NATIVE === "1" ? openAddon() : undefined;
const opened: Disposable[] = [];
const cleanup = () => close(opened.toReversed().map((artifact) => () => artifact[Symbol.dispose]()));

try {
  group("BinHex buffered resource read", () => {
    bench("TypeScript $length bytes", function* (state: BenchState<{ length: number }>) {
      const length = state.get("length");
      yield async () => {
        const archive = await openBinHex(createByteSource(input));
        do_not_optimize((await archive.read("resource", { offset, length })).bytes);
      };
    }).args("length", lengths);
    if (addon) {
      bench("Node-API $length bytes", function* (state: BenchState<{ length: number }>) {
        const length = state.get("length");
        yield () => do_not_optimize(addon.readBinHex(input, "resource", offset, length).bytes);
      }).args("length", lengths);
    }
    bench("Wasm $variant $length bytes", async function* (
      state: BenchState<{ variant: typeof wasmVariants[number]; length: number }>,
    ) {
      const artifact = await openWasm("file", state.get("variant"));
      opened.push(artifact);
      const length = state.get("length");
      yield () => do_not_optimize(artifact.readBinHex(input, "resource", offset, length).bytes);
    }).args({ variant: wasmVariants, length: lengths });
  });
  await report();
} catch (reason) {
  await close([cleanup], [reason]);
  throw reason;
}
await cleanup();
