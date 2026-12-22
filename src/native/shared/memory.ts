/** Allocate the memory shape required by the shared Wasm linker. @module */

/** Each arena or directly imported Wasm module receives its own linear memory. */
export function createSharedMemory(): WebAssembly.Memory {
  return new WebAssembly.Memory({ initial: 256, maximum: 4096, shared: true });
}
