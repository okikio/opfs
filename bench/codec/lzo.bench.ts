/** Measure whole blocks, including source windows and owned output copies. @module */
import { decodeBase64 } from "@std/encoding/base64";
import { bench, do_not_optimize } from "mitata";
import { resolve } from "node:path";
import { env, getBuiltinModule, platform } from "node:process";
import { type BenchState, expectBytes, report } from "#bench/harness/result.ts";
import { openWasm, wasmVariants } from "#harness/native.ts";
import { decodeLzo1x, encodeLzo1x } from "#src/codec/lzo/mod.ts";
import { createByteSource } from "#src/source.ts";
import { lzoCases } from "#tests/fixtures/lzo/cases.ts";
import liblzo from "#tests/fixtures/lzo/liblzo2.json" with { type: "json" };

const cases = lzoCases();
const fixtures = {
  literal: decodeBase64(liblzo.literal),
  repeated: decodeBase64(liblzo.repeated),
  distant: decodeBase64(liblzo.distant),
};
type InputType = keyof typeof fixtures;

bench("LZO1X decode / $input", function* (state: BenchState<{ input: InputType }>) {
  const input = state.get("input");
  const source = createByteSource(fixtures[input]);
  const decodedBytes = cases[input].input.length;
  yield async () => do_not_optimize(await decodeLzo1x(source, { decodedBytes }));
}).args({ input: Object.keys(fixtures) });

bench("LZO1X encode / $input", function* (state: BenchState<{ input: InputType }>) {
  const { input } = cases[state.get("input")];
  yield () => do_not_optimize(encodeLzo1x(input));
}).args({ input: Object.keys(fixtures) });

type Call = (source: Uint8Array, size: bigint, output: Uint8Array, length: bigint) => number;
interface LibraryType {
  readonly lib: { close(): void };
  readonly functions: { readonly opfs_lzo1x_read: Call; readonly opfs_lzo1x_write: Call };
}

/** Load only for an explicitly requested native run, before timed callbacks. */
function open(): LibraryType | undefined {
  if (env.BENCH_NATIVE !== "1") return;
  const api = getBuiltinModule("node:ffi") as {
    dlopen(path: string, symbols: Record<string, { arguments: string[]; return: string }>): LibraryType;
  };
  const file = platform === "win32" ? "opfs.dll" : platform === "darwin" ? "libopfs.dylib" : "libopfs.so";
  const shape = { arguments: ["buffer", "uint64", "buffer", "uint64"], return: "int32" };
  return api.dlopen(resolve(env.OPFS_NATIVE_DIR ?? ".tmp/native", file), {
    opfs_lzo1x_read: shape,
    opfs_lzo1x_write: shape,
  });
}

const library = open();
if (env.BENCH_WASM === "1") {
  bench("LZO1X Wasm decode / $variant / $input", async function* (
    state: BenchState<{ variant: typeof wasmVariants[number]; input: InputType }>,
  ) {
    using native = await openWasm("file", state.get("variant"));
    const input = state.get("input");
    const source = fixtures[input];
    const length = cases[input].input.length;
    const read = native.readLzoBlock!;
    yield () => do_not_optimize(read(source, length));
  }).args({ variant: wasmVariants, input: Object.keys(fixtures) });

  bench("LZO1X Wasm encode / $variant / $input", async function* (
    state: BenchState<{ variant: typeof wasmVariants[number]; input: InputType }>,
  ) {
    using native = await openWasm("file", state.get("variant"));
    const { input } = cases[state.get("input")];
    const capacity = input.length + Math.floor(input.length / 4) + 8;
    const write = native.writeLzoBlock!;
    yield () => do_not_optimize(write(input, capacity));
  }).args({ variant: wasmVariants, input: Object.keys(fixtures) });
}
if (library) {
  const { opfs_lzo1x_read: read, opfs_lzo1x_write: write } = library.functions;
  bench("LZO1X C ABI decode / $input", function* (state: BenchState<{ input: InputType }>) {
    const input = state.get("input");
    const source = fixtures[input];
    const expected = cases[input].input;
    const bytes = expected.length;
    const size = BigInt(source.length), length = BigInt(bytes);
    const checked = new Uint8Array(bytes);
    if (read(source, size, checked, length) !== 0) throw new Error(`LZO1X C decode preflight failed for ${input}.`);
    expectBytes(checked, expected, `LZO1X C decode / ${input}`);
    yield () => {
      const output = new Uint8Array(bytes);
      do_not_optimize(read(source, size, output, length));
      do_not_optimize(output);
    };
  }).args({ input: Object.keys(fixtures) });
  bench("LZO1X C ABI encode / $input", function* (state: BenchState<{ input: InputType }>) {
    const name = state.get("input");
    const { input } = cases[name];
    const capacity = input.length + Math.floor(input.length / 4) + 8;
    const size = BigInt(input.length), length = BigInt(capacity);
    const checked = new Uint8Array(capacity);
    const written = write(input, size, checked, length);
    if (written < 3 || written > capacity) throw new Error(`LZO1X C encode preflight failed for ${name}.`);
    expectBytes(checked.subarray(0, written), encodeLzo1x(input), `LZO1X C encode / ${name}`);
    yield () => {
      const output = new Uint8Array(capacity);
      const written = write(input, size, output, length);
      do_not_optimize(output.slice(0, written));
    };
  }).args({ input: Object.keys(fixtures) });
}
try {
  await report();
} finally {
  library?.lib.close();
}
