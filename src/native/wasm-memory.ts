/** Scope linear-memory allocations to one synchronous exchange. @module */
export interface WasmAllocatorType {
  opfs_alloc(length: number): number;
  opfs_free(pointer: number, length: number): void;
}

/** Stage disjoint input and output ranges for one synchronous call. */
export type WasmCall = <Type>(
  inputs: readonly Uint8Array[],
  out: number,
  run: (pointers: readonly number[], target: number) => Type,
) => Type;

/** Make fresh views after allocations, including when the shared memory grows. */
export function createWasmCall(exports: WasmAllocatorType, memory: WebAssembly.Memory): WasmCall {
  return <Type>(
    inputs: readonly Uint8Array[],
    out: number,
    run: (pointers: readonly number[], target: number) => Type,
  ): Type => {
    const sizes = [...inputs.map((bytes) => bytes.length), out];
    const pointers: number[] = [];
    try {
      for (const size of sizes) {
        const pointer = size === 0 ? 0 : exports.opfs_alloc(size);
        if (size > 0 && pointer === 0) throw new RangeError("opfs.wasm could not allocate memory.");
        pointers.push(pointer);
      }
      inputs.forEach((bytes, index) => {
        if (bytes.length) new Uint8Array(memory.buffer, pointers[index]!, bytes.length).set(bytes);
      });
      return run(pointers.slice(0, inputs.length), pointers[inputs.length]!);
    } finally {
      pointers.forEach((pointer, index) => {
        if (pointer) exports.opfs_free(pointer, sizes[index]!);
      });
    }
  };
}
