/// <reference lib="webworker" />

/** One lane in the shared Wasm qualification fixture. */
export interface SharedWasmRequestType {
  readonly operation:
    | "xz"
    | "binhex"
    | "lz4-frame"
    | "deflate"
    | "deflate-stream"
    | "deflate-write"
    | "deflate-write-stream"
    | "deflate-fixed"
    | "deflate-fixed-stream";
  readonly flags: number;
  readonly dictionary?: { readonly id: number; readonly address: number; readonly length: number };
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly stack: number;
  readonly tls: number;
  readonly input: number;
  readonly length: number;
  readonly offset: number;
  readonly output: number;
  readonly size: number;
  readonly control: number;
  readonly receipt: number;
}

interface ExportsType {
  readonly __stack_pointer: { value: number };
  readonly __wasm_init_tls: (pointer: number) => void;
  readonly opfs_binhex_read: (
    input: number,
    length: number,
    offset: number,
    flags: number,
    output: number,
    size: number,
  ) => number;
  readonly opfs_deflate_read: (input: number, length: number, format: number, output: number, size: number) => number;
  readonly opfs_deflate_write: (input: number, length: number, format: number, output: number, size: number) => number;
  readonly opfs_deflate_write_open: (format: number, input: number, output: number, blocks: number) => number;
  readonly opfs_deflate_fixed_open: (format: number, input: number, output: number, blocks: number) => number;
  readonly opfs_deflate_fixed_write: (
    input: number,
    length: number,
    format: number,
    output: number,
    size: number,
  ) => number;
  readonly opfs_deflate_open: (format: number, input: number, output: number, blocks: number) => number;
  readonly opfs_zlib_dictionary_open: (
    id: number,
    suffix: number,
    length: number,
    input: number,
    output: number,
    blocks: number,
  ) => number;
  readonly opfs_zlib_dictionary_write_open: ExportsType["opfs_zlib_dictionary_open"];
  readonly opfs_deflate_step: (
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    finalInput: number,
    receipt: number,
  ) => number;
  readonly opfs_lz4_frame_open: (input: number, output: number, block: number, blocks: number) => number;
  readonly opfs_lz4_frame_step: ExportsType["opfs_deflate_step"];
  readonly opfs_close: (handle: number) => number;
  readonly opfs_xz_read: (input: number, length: number, offset: bigint, output: number, size: number) => number;
}

/** Exercise the raw ABI over several calls while this Worker owns its stack, TLS and destination range. */
function streamCodec(lane: ExportsType, data: SharedWasmRequestType): number {
  const open = data.operation === "deflate-fixed-stream"
    ? lane.opfs_deflate_fixed_open
    : data.operation === "deflate-write-stream"
    ? lane.opfs_deflate_write_open
    : lane.opfs_deflate_open;
  const dictionary = data.dictionary;
  const preset = data.operation === "deflate-fixed-stream"
    ? lane.opfs_zlib_dictionary_write_open
    : lane.opfs_zlib_dictionary_open;
  const lz4 = data.operation === "lz4-frame";
  const step = lz4 ? lane.opfs_lz4_frame_step : lane.opfs_deflate_step;
  const handle = lz4
    ? lane.opfs_lz4_frame_open(data.length, data.size, 65536, 16)
    : dictionary
    ? preset(dictionary.id, dictionary.address, dictionary.length, data.length, data.size, 16)
    : open(data.flags, data.length, data.size, 16);
  if (!handle) throw new RangeError("Shared Wasm could not open a codec stream.");
  try {
    let read = 0;
    let written = 0;
    while (true) {
      const offered = Math.min(data.operation === "deflate-stream" ? 29 : 719, data.length - read);
      const space = Math.min(513, data.size - written);
      const status = step(
        handle,
        data.input + read,
        offered,
        data.output + written,
        space,
        Number(read + offered === data.length),
        data.receipt,
      );
      if (status < 0) return status;
      const receipt = new DataView(data.memory.buffer, data.receipt, 8);
      const consumed = receipt.getUint32(0, true);
      const produced = receipt.getUint32(4, true);
      if (consumed > offered || produced > space) throw new Error("Shared codec counts exceed their spans.");
      read += consumed;
      written += produced;
      if (status === 2) {
        if (read !== data.length || written !== data.size) throw new Error("Shared codec completion was short.");
        return 0;
      }
      if (consumed === 0 && produced === 0) throw new Error("Shared codec did not progress.");
    }
  } finally {
    lane.opfs_close(handle);
  }
}

/** The fixed ABI returns an extent, while this fixture reports zero on full success. */
function writeFixed(lane: ExportsType, data: SharedWasmRequestType): number {
  const written = lane.opfs_deflate_fixed_write(data.input, data.length, data.flags, data.output, data.size);
  if (written < 0) return written;
  if (written !== data.size) throw new Error("Shared fixed DEFLATE completion was short.");
  return 0;
}

/** Every worker receives distinct stack and TLS allocations from the owner. */
globalThis.addEventListener("message", ({ data }: MessageEvent<SharedWasmRequestType>) => {
  try {
    const { exports } = new WebAssembly.Instance(data.module, { env: { memory: data.memory } });
    const lane = exports as unknown as ExportsType;
    lane.__stack_pointer.value = data.stack;
    lane.__wasm_init_tls(data.tls);
    const control = new Int32Array(data.memory.buffer, data.control, 3);
    Atomics.add(control, 0, 1);
    globalThis.postMessage({ ready: true });
    if (Atomics.wait(control, 1, 0, 10_000) === "timed-out") throw new Error("Shared Wasm admission timed out.");
    const status = data.operation === "xz"
      ? lane.opfs_xz_read(data.input, data.length, BigInt(data.offset), data.output, data.size)
      : data.operation === "binhex"
      ? lane.opfs_binhex_read(data.input, data.length, data.offset, data.flags, data.output, data.size)
      : data.operation === "deflate"
      ? lane.opfs_deflate_read(data.input, data.length, data.flags, data.output, data.size)
      : data.operation === "deflate-write"
      ? lane.opfs_deflate_write(data.input, data.length, data.flags, data.output, data.size)
      : data.operation === "deflate-fixed"
      ? writeFixed(lane, data)
      : streamCodec(lane, data);
    Atomics.add(control, 2, 1);
    globalThis.postMessage({ status });
  } catch (error) {
    globalThis.postMessage({ error: String(error) });
  }
}, { once: true });
