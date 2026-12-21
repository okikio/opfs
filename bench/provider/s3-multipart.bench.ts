/** Measures complete multipart publication against one disposable Silo bucket. @module */
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { openWasm } from "#harness/native.ts";
import { openSiloObject, siloDeadline } from "#harness/silo.ts";

const width = 5 * 1024 * 1024;
const bytes = Uint8Array.from({ length: 2 * width + 731 }, (_, index) => (index * 71 + (index >>> 8)) % 251);

function source(): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const end = Math.min(offset + 65536, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

bench("Silo multipart / $backend / $slots active parts", async function* (
  state: BenchState<{ backend: "typescript" | "wasm"; slots: number }>,
) {
  using native = state.get("backend") === "wasm" ? await openWasm("inline", "scalar") : undefined;
  await using object = await openSiloObject({
    partSize: width,
    multipart: { maxInFlightBytes: width * state.get("slots"), ...(native ? { native } : {}) },
  });
  yield async () =>
    do_not_optimize(await object.client.put(object.key, source(), { size: bytes.length, signal: siloDeadline() }));
}).args({ backend: ["typescript", "wasm"], slots: [1, 2] });

await report();
