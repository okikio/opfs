/// <reference lib="webworker" />

/** One lane in the shared Wasm qualification fixture. */
export interface SharedXzRequestType {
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
  readonly opfs_xz_read: (input: number, length: number, offset: bigint, output: number, size: number) => number;
}

/** Every worker receives distinct stack and TLS allocations from the owner. */
globalThis.addEventListener("message", ({ data }: MessageEvent<SharedXzRequestType>) => {
  try {
    const { exports } = new WebAssembly.Instance(data.module, { env: { memory: data.memory } });
    const lane = exports as unknown as ExportsType;
    lane.__stack_pointer.value = data.stack;
    lane.__wasm_init_tls(data.tls);
    const control = new Int32Array(data.memory.buffer, data.control, 3);
    Atomics.add(control, 0, 1);
    globalThis.postMessage({ ready: true });
    if (Atomics.wait(control, 1, 0, 10_000) === "timed-out") throw new Error("Shared XZ admission timed out.");
    const status = lane.opfs_xz_read(data.input, data.length, BigInt(data.offset), data.output, data.size);
    Atomics.add(control, 2, 1);
    globalThis.postMessage({ status });
  } catch (error) {
    globalThis.postMessage({ error: String(error) });
  }
}, { once: true });
