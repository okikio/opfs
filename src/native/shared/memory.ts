/** Allocate the memory shape required by the shared Wasm linker. @module */

const pageBytes = 65536;
const initialPages = 256;
const maximumPages = 4096;

/** Linear memory reserved at module startup, including its static data. */
export const sharedInitialBytes: number = initialPages * pageBytes;
/** Linear memory ceiling used by the shared build and its host import. */
export const sharedMaximumBytes: number = maximumPages * pageBytes;

/** Each arena or directly imported Wasm module receives its own linear memory. */
export function createSharedMemory(): WebAssembly.Memory {
  return new WebAssembly.Memory({ initial: initialPages, maximum: maximumPages, shared: true });
}
