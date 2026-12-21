/** Measure complete buffered and streaming DEFLATE delivery, including output allocation. @module */
import { readFile } from "node:fs/promises";
import { deflateRawSync } from "node:zlib";
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import { env } from "node:process";
import { openAddon, openWasm } from "#harness/native.ts";
import { zlibDictionaries, zlibDictionaryWrites } from "#tests/harness/zlib-dictionary.ts";
import { decompressDeflate } from "#src/codec/inflate.ts";
import { compressStream, decompressStream } from "#src/codec/native.ts";
import { toByteStream } from "#src/stream/source.ts";

const gzip = new Uint8Array(
  await readFile(new URL("../../crates/core/tests/fixtures/deflate/dynamic.gzip", import.meta.url)),
);
const length = 135001;

bench(
  "gzip 135001 bytes through $runtime",
  async function* (state: BenchState<{ runtime: "typescript" | "scalar" | "simd" }>) {
    const runtime = state.get("runtime");
    if (runtime === "typescript") {
      yield async () =>
        do_not_optimize(await new Response(decompressDeflate(toByteStream(gzip), "gzip", {})).arrayBuffer());
    } else {
      using wasm = await openWasm("file", runtime);
      yield () => do_not_optimize(wasm.readDeflate(gzip, "gzip", length));
    }
  },
).args("runtime", ["typescript", "scalar", "simd"]);

bench(
  "gzip 135001 bytes through $variant streaming Wasm",
  async function* (state: BenchState<{ variant: "scalar" | "simd" }>) {
    using native = await openWasm("file", state.get("variant"));
    yield async () =>
      do_not_optimize(
        await new Response(decompressStream(toByteStream(gzip), "gzip", {
          native,
          maxOutputBytes: length,
          outputChunkBytes: 4096,
        })).arrayBuffer(),
      );
  },
).args("variant", ["scalar", "simd"]);

const gzipSequence = new Uint8Array(gzip.length * 4);
for (let at = 0; at < gzipSequence.length; at += gzip.length) gzipSequence.set(gzip, at);
const gzipRuntimes = ["typescript", "scalar", "simd"] as const;

bench("4 gzip members / $runtime stream", async function* (
  state: BenchState<{ runtime: typeof gzipRuntimes[number] }>,
) {
  const runtime = state.get("runtime");
  using native = runtime === "typescript" ? undefined : await openWasm("file", runtime);
  yield async () =>
    do_not_optimize(
      await new Response(decompressStream(toByteStream(gzipSequence), "gzip", {
        ...(native ? { native } : {}),
        concatenatedGzip: true,
        maxSourceBytes: gzipSequence.length,
        maxOutputBytes: length * 4,
        inputChunkBytes: 4096,
        outputChunkBytes: 4096,
      })).arrayBuffer(),
    );
}).args("runtime", [...gzipRuntimes]);

const zlibFixtures = zlibDictionaries(
  await readFile(new URL("../../crates/core/tests/fixtures/deflate/zlib-dictionary.tsv", import.meta.url), "utf8"),
);
const zlibRuntimes = ["typescript", "scalar", "simd"] as const;

// Measure dictionary admission and verified output with an already opened backend.
bench("preset zlib $window-byte window / $runtime stream", async function* (
  state: BenchState<{ runtime: typeof zlibRuntimes[number]; window: 512 | 32768 }>,
) {
  const runtime = state.get("runtime");
  const { wire, dictionary, expected } = zlibFixtures[state.get("window") === 512 ? 0 : 1]!;
  using native = runtime === "typescript" ? undefined : await openWasm("file", runtime);
  yield async () =>
    do_not_optimize(
      await new Response(decompressStream(toByteStream(wire), "deflate", {
        ...(native ? { native } : {}),
        zlibDictionary: dictionary,
        maxSourceBytes: wire.length,
        maxOutputBytes: expected.length,
        outputChunkBytes: 4096,
      })).arrayBuffer(),
    );
}).args("window", [512, 32768]).args("runtime", [...zlibRuntimes]);

const presetWrite = zlibDictionaryWrites(
  await readFile(
    new URL("../../crates/core/tests/fixtures/deflate/zlib-dictionary-write.tsv", import.meta.url),
    "utf8",
  ),
).at(-1)!;

// Include admission and framing. Reuse the selected backend and keep verification in the tests.
bench(
  "preset zlib 16413 bytes / $runtime writer",
  async function* (state: BenchState<{ runtime: typeof zlibRuntimes[number] }>) {
    const runtime = state.get("runtime");
    using native = runtime === "typescript" ? undefined : await openWasm("file", runtime);
    yield async () =>
      do_not_optimize(
        await new Response(compressStream(toByteStream(presetWrite.plain), "deflate", {
          ...(native ? { native } : {}),
          zlibDictionary: presetWrite.dictionary,
          inputChunkBytes: 4096,
          outputChunkBytes: 4096,
        })).arrayBuffer(),
      );
  },
).args("runtime", [...zlibRuntimes]);

if (env.BENCH_NATIVE === "1") {
  const dictionary = presetWrite.dictionary;
  const input = Uint8Array.from({ length: 4 * 128 * 1024 }, (_, at) => dictionary[dictionary.length - 900 + at % 900]!);
  const write = openAddon().writeZlibDictionaryParallel;
  if (!write) throw new Error("The native addon lacks the parallel zlib dictionary writer.");
  // The synchronous call includes worker startup, ordered output assembly, and joining.
  bench("preset zlib 512 KiB / $workers native workers", function* (state: BenchState<{ workers: number }>) {
    const workers = state.get("workers");
    yield () => do_not_optimize(write(input, dictionary, workers));
  }).args("workers", [1, 2, 4]);
}

const matchBytes = 512 * 1024;
const patterns = {
  "long distance": () => Uint8Array.from({ length: matchBytes }, (_, at) => ((at % 7001) * 23) % 251),
  "distance one": () => new Uint8Array(matchBytes).fill(65),
  "short period": () => Uint8Array.from({ length: matchBytes }, (_, at) => "native".charCodeAt(at % 6)),
};

bench(
  "raw DEFLATE 512 KiB ($pattern) through $variant Wasm",
  async function* (state: BenchState<{ pattern: keyof typeof patterns; variant: "scalar" | "simd" }>) {
    const packed = deflateRawSync(patterns[state.get("pattern")]());
    using wasm = await openWasm("file", state.get("variant"));
    yield () => do_not_optimize(wasm.readDeflate(packed, "deflate-raw", matchBytes));
  },
).args({
  pattern: ["long distance", "distance one", "short period"],
  variant: ["scalar", "simd"],
});

bench(
  "$strategy $format 512 KiB through $variant Wasm",
  async function* (
    state: BenchState<{
      format: "gzip" | "deflate" | "deflate-raw";
      variant: "scalar" | "simd";
      strategy: "fixed" | "stored";
    }>,
  ) {
    const bytes = patterns["long distance"]();
    const format = state.get("format");
    using wasm = await openWasm("file", state.get("variant"));
    const write = state.get("strategy") === "fixed" ? wasm.writeFixedDeflate : wasm.writeDeflate;
    yield () => do_not_optimize(write(bytes, format));
  },
).args({ format: ["gzip", "deflate", "deflate-raw"], variant: ["scalar", "simd"], strategy: ["stored", "fixed"] });

bench(
  "$strategy gzip 512 KiB through $variant streaming Wasm ($inputChunkBytes B input)",
  async function* (
    state: BenchState<{ variant: "scalar" | "simd"; inputChunkBytes: number; strategy: "fixed" | "stored" }>,
  ) {
    const bytes = patterns["long distance"]();
    const inputChunkBytes = state.get("inputChunkBytes");
    const compressionStrategy = state.get("strategy");
    using native = await openWasm("file", state.get("variant"));
    yield async () =>
      do_not_optimize(
        await new Response(compressStream(toByteStream(bytes), "gzip", {
          native,
          compressionStrategy,
          maxChunkBytes: bytes.length,
          inputChunkBytes,
          outputChunkBytes: 4096,
        })).arrayBuffer(),
      );
  },
).args({ variant: ["scalar", "simd"], inputChunkBytes: [1024, 16384], strategy: ["stored", "fixed"] });

let seed = 0x1357_9bdf;
const highEntropy = Uint8Array.from({ length: matchBytes }, () => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed;
});

bench(
  "fixed gzip 512 KiB of high-entropy input through $variant Wasm",
  async function* (state: BenchState<{ variant: "scalar" | "simd" }>) {
    using wasm = await openWasm("file", state.get("variant"));
    yield () => do_not_optimize(wasm.writeFixedDeflate(highEntropy, "gzip"));
  },
).args({ variant: ["scalar", "simd"] });

await report();
