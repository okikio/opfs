/** Memory import for the scalar Wasm asset when loaded as a Deno ES module. @module */
import { createSharedMemory } from "./memory.ts";

export const memory: WebAssembly.Memory = createSharedMemory();
