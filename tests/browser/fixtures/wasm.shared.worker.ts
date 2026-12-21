/// <reference lib="webworker" />

/** One lane in the shared Wasm qualification fixture. */
export interface SharedWasmRequestType {
  readonly operation: "xz" | "binhex" | "deflate";
  readonly flags: number;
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
  readonly opfs_xz_read: (input: number, length: number, offset: bigint, output: number, size: number) => number;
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
      : lane.opfs_deflate_read(data.input, data.length, data.flags, data.output, data.size);
    Atomics.add(control, 2, 1);
    globalThis.postMessage({ status });
  } catch (error) {
    globalThis.postMessage({ error: String(error) });
  }
}, { once: true });
