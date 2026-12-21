/** Measures sequential HEAD and conditional GET against a disposable Silo endpoint. @module */
import { bench, do_not_optimize, group } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openAddon, openFfi, openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { openSiloObject, siloAt, siloDeadline, siloSizes } from "#harness/silo.ts";
import { readS3Range } from "#src/backend/s3/rust.ts";
import { close } from "#src/close.ts";

const object = await openSiloObject();
const { client, key } = object;
const resources: Disposable[] = [];
const cleanups = [
  () => object[Symbol.asyncDispose](),
  () => close(resources.toReversed().map((resource) => () => resource[Symbol.dispose]())),
];

try {
  group("Silo HEAD and ranged GET", () => {
    bench("TypeScript $size bytes", function* (state: BenchState<{ size: number }>) {
      const length: number = state.get("size");
      yield async () => {
        const deadline = siloDeadline();
        const metadata = await client.head(key, { signal: deadline });
        if (!metadata?.etag) throw new Error("The Silo object has no revision for the conditional GET.");
        const stream = await client.get(key, {
          at: siloAt,
          length,
          revision: { kind: "etag", value: metadata.etag },
          signal: deadline,
        });
        do_not_optimize(await new Response(stream).arrayBuffer());
      };
    }).args("size", siloSizes);

    bench("$backend $size bytes", function* (state: BenchState<{ backend: string; size: number }>) {
      const length: number = state.get("size");
      const native = state.get("backend") === "Node-API" ? openAddon() : openFfi();
      if (Symbol.dispose in native) resources.push(native);
      yield async () => do_not_optimize((await readS3Range(client, native, key, siloAt, length, siloDeadline())).bytes);
    }).args({ backend: ["Node-API", "C ABI"], size: siloSizes });

    bench("Wasm $delivery $variant $size bytes", async function* (
      state: BenchState<
        { delivery: typeof wasmDeliveries[number]; variant: typeof wasmVariants[number]; size: number }
      >,
    ) {
      const length: number = state.get("size");
      const native = await openWasm(state.get("delivery"), state.get("variant"));
      resources.push(native);
      yield async () => do_not_optimize((await readS3Range(client, native, key, siloAt, length, siloDeadline())).bytes);
    }).args({ delivery: wasmDeliveries, variant: wasmVariants, size: siloSizes });
  });
  await report();
} catch (reason) {
  await close(cleanups, [reason]);
  throw reason;
}
await close(cleanups);
