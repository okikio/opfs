/**
 * Compare LZ4 decoding and writing through portable and native frame paths.
 *
 * Each lane decodes the same independent liblz4 frames through `createLz4Decoder`, so the time includes the frame,
 * the work ledger and the output chunks that every backend shares. Three frames cover the shapes that matter:
 *
 * - `independent`: 130 KiB of mostly literal bytes in independent blocks with block and content checksums.
 * - `dependent`: the same 130 KiB as linked blocks, about half matches.
 * - `block7`: 1.05 MiB that is almost all long overlapping matches.
 *
 * The native test family checks the decoded bytes separately. See `backends.ts` for which lanes load.
 */
import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import {
  createLegacyLz4Decoder,
  createLegacyLz4Encoder,
  createLz4Decoder,
  createLz4Encoder,
  type Lz4OptionsType,
} from "#src/codec/lz4/mod.ts";
import type { Native } from "#src/native/types.ts";
import fixtures from "#tests/fixtures/lz4/independent.json" with { type: "json" };
import dictionaryFixture from "#tests/fixtures/lz4/dictionary.json" with { type: "json" };
import independent from "#tests/fixtures/lz4/parallel.json" with { type: "json" };
import { type BenchState, report } from "#bench/harness/result.ts";
import { backends } from "./backends.ts";

/** Borrows the frame in 64 KiB chunks, as a file stream would give it. */
function input(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(at, at + 65536));
      at += 65536;
    },
  }, { highWaterMark: 0 });
}

/** Drains the decoded output and returns its size without retaining chunks. */
async function decode(
  frame: Uint8Array,
  native: Native,
  frameBackend: NonNullable<Lz4OptionsType["frameBackend"]> = "portable",
): Promise<number> {
  const decoder = createLz4Decoder(input(frame), { native, frameBackend, maxBlockBytes: 4 * 1024 * 1024 });
  let size = 0;
  for await (const part of decoder.stream) size += part.length;
  await decoder.finished;
  return size;
}

const kernels = await backends({
  lz4FrameAdmission: true,
  lz4FrameParallel: true,
  lz4Write: true,
  lz4WriteDictionary: true,
  lz4WriteDictionaryParallel: true,
  lz4Legacy: true,
  lz4LegacyParallel: true,
});
const byName = new Map(kernels.map((native) => [native.backend, native]));
const names = ["independent", "dependent", "block7"] as const;

bench("lz4/$name $backend", function* (state: BenchState<{ name: typeof names[number]; backend: Native["backend"] }>) {
  const name = state.get("name");
  const native = byName.get(state.get("backend"))!;
  const frame = decodeBase64(fixtures.frames[name].archive);
  yield async () => do_not_optimize(await decode(frame, native));
}).args({ name: [...names], backend: [...byName.keys()] });

const frameBackends = kernels.filter(({ createLz4FrameDecoder }) => createLz4FrameDecoder !== undefined);

bench("lz4 native stream / $name $backend", function* (
  state: BenchState<{ name: typeof names[number]; backend: Native["backend"] }>,
) {
  const native = byName.get(state.get("backend"))!;
  const frame = decodeBase64(fixtures.frames[state.get("name")].archive);
  yield async () => do_not_optimize(await decode(frame, native, "native"));
}).args({ name: [...names], backend: frameBackends.map(({ backend }) => backend) });

// Measure the bounded frame ABI without a Web Streams wrapper. Native frame correctness has its own test suite.
bench("lz4 frame ABI / $name $backend", function* (
  state: BenchState<{
    name: typeof names[number];
    backend: Native["backend"];
  }>,
) {
  const fixture = fixtures.frames[state.get("name")];
  const encoded = decodeBase64(fixture.archive);
  const native = byName.get(state.get("backend"))!;
  const open = native.createLz4FrameDecoder!;
  yield () => {
    using decoder = open({ maxSourceBytes: encoded.length });
    let offset = 0;
    let total = 0;
    let status: "input" | "output" | "done";
    do {
      const end = Math.min(offset + 65536, encoded.length);
      const result = decoder.step(encoded.subarray(offset, end), 65536, end === encoded.length);
      offset += result.read;
      total += result.bytes.byteLength;
      status = result.status;
    } while (status !== "done");
    do_not_optimize(total);
  };
}).args({ name: [...names], backend: frameBackends.map(({ backend }) => backend) });

const threaded = kernels.filter(({ readLz4FrameParallel }) => readLz4FrameParallel !== undefined);
if (threaded.length) {
  const wire = decodeBase64(independent.wire);
  bench("lz4 buffered native / $backend $workers", function* (
    state: BenchState<{ backend: Native["backend"]; workers: number }>,
  ) {
    const read = byName.get(state.get("backend"))!.readLz4FrameParallel!;
    const workers = state.get("workers");
    yield () => do_not_optimize(read(wire, independent.decoded, { workers }));
  }).args({ backend: threaded.map(({ backend }) => backend), workers: [1, 2, 4] });
}

// Writer lanes include real block framing, checksum, budget and streaming costs. The exact
// wire and failure contract is checked separately in the native writer tests.
const writers = kernels.filter(({ backend, createLz4Writer }) => backend === "pure" || createLz4Writer !== undefined);
const writerProfiles = ["independent", "block7"] as const;
bench("lz4 writer / $name $backend", function* (
  state: BenchState<{ name: typeof writerProfiles[number]; backend: Native["backend"] }>,
) {
  const native = byName.get(state.get("backend"))!;
  const plain = decodeBase64(fixtures.frames[state.get("name")].body);
  const encoderBackend = native.createLz4Writer ? "native" : "portable";
  yield async () => {
    const writer = createLz4Encoder(input(plain), { native, encoderBackend, contentSize: plain.length });
    for await (const chunk of writer.stream) do_not_optimize(chunk);
    do_not_optimize(await writer.finished);
  };
}).args({ name: [...writerProfiles], backend: writers.map(({ backend }) => backend) });

const dictionaryWriters = kernels.filter(({ backend, createLz4DictionaryWriter }) =>
  backend === "pure" || createLz4DictionaryWriter !== undefined
);
const dictionary = { id: dictionaryFixture.id, bytes: decodeBase64(dictionaryFixture.dictionary) };
const dictionarySample = decodeBase64(dictionaryFixture.plain);
const dictionaryPlain = Uint8Array.from(
  { length: 4 * 65536 + dictionarySample.length },
  (_, index) => dictionarySample[index % dictionarySample.length]!,
);
// Include preset copying, frame admission and all output spans. Correctness lives in the native writer suite.
bench("lz4 preset writer / $backend", function* (state: BenchState<{ backend: Native["backend"] }>) {
  const native = byName.get(state.get("backend"))!;
  const encoderBackend = native.createLz4DictionaryWriter ? "native" : "portable";
  yield async () => {
    const writer = createLz4Encoder(input(dictionaryPlain), {
      native,
      encoderBackend,
      dictionary,
      contentSize: dictionaryPlain.length,
    });
    for await (const chunk of writer.stream) do_not_optimize(chunk);
    do_not_optimize(await writer.finished);
  };
}).args({ backend: dictionaryWriters.map(({ backend }) => backend) });

const bufferedWriters = kernels.filter(({ writeLz4FrameParallel }) => writeLz4FrameParallel !== undefined);
if (bufferedWriters.length) {
  bench("lz4 buffered preset writer / $backend $mode $workers", function* (
    state: BenchState<{ backend: Native["backend"]; mode: "independent" | "linked"; workers: number }>,
  ) {
    const write = byName.get(state.get("backend"))!.writeLz4FrameParallel!;
    const options = { dictionary, blockMode: state.get("mode"), workers: state.get("workers") };
    yield () => do_not_optimize(write(dictionaryPlain, dictionaryPlain.length + 128, options));
  }).args({ backend: bufferedWriters.map(({ backend }) => backend), mode: ["independent", "linked"], workers: [1, 4] });
}

const legacyBackends = kernels.filter(({ backend, createLegacyLz4FrameDecoder, createLegacyLz4Writer }) =>
  backend === "pure" || (createLegacyLz4FrameDecoder && createLegacyLz4Writer)
);
const legacyPlain = new Uint8Array(8 * 1024 * 1024 + 17).fill(77);
const legacyReference = createLegacyLz4Encoder(input(legacyPlain));
const legacyWire = new Uint8Array(await new Response(legacyReference.stream).arrayBuffer());
await legacyReference.finished;
bench("lz4 legacy write / $backend", function* (state: BenchState<{ backend: Native["backend"] }>) {
  const native = byName.get(state.get("backend"))!;
  const encoderBackend = native.createLegacyLz4Writer ? "native" : "portable";
  yield async () => {
    const writer = createLegacyLz4Encoder(input(legacyPlain), { native, encoderBackend });
    for await (const part of writer.stream) do_not_optimize(part);
    do_not_optimize(await writer.finished);
  };
}).args({ backend: legacyBackends.map(({ backend }) => backend) });
bench("lz4 legacy read / $backend", function* (state: BenchState<{ backend: Native["backend"] }>) {
  const native = byName.get(state.get("backend"))!;
  const frameBackend = native.createLegacyLz4FrameDecoder ? "native" : "portable";
  yield async () => {
    const reader = createLegacyLz4Decoder(input(legacyWire), { native, frameBackend });
    for await (const part of reader.stream) do_not_optimize(part);
    do_not_optimize(await reader.finished);
  };
}).args({ backend: legacyBackends.map(({ backend }) => backend) });

const bufferedLegacy = kernels.filter(({ readLegacyLz4FrameParallel, writeLegacyLz4FrameParallel }) =>
  readLegacyLz4FrameParallel !== undefined && writeLegacyLz4FrameParallel !== undefined
);
if (bufferedLegacy.length) {
  const plain = new Uint8Array(32 * 1024 * 1024).fill(77);
  const reference = createLegacyLz4Encoder(input(plain));
  const wire = new Uint8Array(await new Response(reference.stream).arrayBuffer());
  await reference.finished;
  bench("lz4 legacy buffered write / $backend $workers", function* (
    state: BenchState<{ backend: Native["backend"]; workers: number }>,
  ) {
    const write = byName.get(state.get("backend"))!.writeLegacyLz4FrameParallel!;
    const options = { workers: state.get("workers") };
    yield () => do_not_optimize(write(plain, wire.length, options));
  }).args({ backend: bufferedLegacy.map(({ backend }) => backend), workers: [1, 4] });
  bench("lz4 legacy buffered read / $backend $workers", function* (
    state: BenchState<{ backend: Native["backend"]; workers: number }>,
  ) {
    const read = byName.get(state.get("backend"))!.readLegacyLz4FrameParallel!;
    const options = { workers: state.get("workers") };
    yield () => do_not_optimize(read(wire, plain.length, options));
  }).args({ backend: bufferedLegacy.map(({ backend }) => backend), workers: [1, 4] });
}

try {
  await report();
} finally {
  for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
}
