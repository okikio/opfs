/**
 * Drain complete BZh1 streams from the same stable sources on the portable and loaded native writers.
 * Fixture decoding and addon loading are outside timing. Writer setup, output and release are inside it.
 */
import { bench, do_not_optimize } from "mitata";
import { env } from "node:process";
import { decodeBase64 } from "@std/encoding/base64";
import { type BzipEncoderOptionsType, createBzipEncoder } from "#src/codec/bzip/mod.ts";
import { createByteSource } from "#src/source.ts";
import corpus from "#tests/fixtures/bzip/independent.json" with { type: "json" };
import { type BenchState, report } from "#bench/harness/result.ts";
import { backends } from "../native/backends.ts";

const names = ["multiblock", "run-boundaries", "long-run"] as const;
const kernels = env.BENCH_NATIVE === "1" ? await backends({ bzipWrite: true }) : [];
const writers = new Map<string, BzipEncoderOptionsType>([["portable", {}]]);
for (const native of kernels) {
  if (native.createBzipWriter) writers.set(native.backend, { encoderBackend: "native", native });
}

bench("bzip write / $input $backend", function* (state: BenchState<{ input: typeof names[number]; backend: string }>) {
  const input = corpus.fixtures.find(({ name }) => name === state.get("input"))!;
  const source = createByteSource(decodeBase64(input.body));
  const options = writers.get(state.get("backend"))!;
  yield async () => {
    const encoder = createBzipEncoder(source, options);
    for await (const chunk of encoder.stream) do_not_optimize(chunk);
    do_not_optimize(await encoder.finished);
  };
}).args({ input: [...names], backend: [...writers.keys()] });

try {
  await report();
} finally {
  for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
}
