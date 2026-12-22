/** Owns one imported linear memory and partitions it before any worker starts. @module */
import { WASM_ABI_VERSION } from "../types.ts";
import { createSharedMemory } from "./memory.ts";

/** Worker stack extent reserved by the arena owner. */
const stackBytes = 1024 * 1024;

interface ExportsType {
  readonly __stack_pointer: WebAssembly.Global;
  readonly __tls_align: WebAssembly.Global;
  readonly __tls_size: WebAssembly.Global;
  __wasm_init_tls(address: number): void;
  opfs_abi_version(): number;
  opfs_alloc(bytes: number): number;
}

export interface SharedLaneType {
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly stack: number;
  readonly tls: number;
}

/** Reacquire the view after growth. Older shared buffers keep their former length. */
export function sharedBuffer(memory: WebAssembly.Memory): SharedArrayBuffer {
  const buffer: unknown = memory.buffer;
  if (!(buffer instanceof SharedArrayBuffer)) throw new TypeError("Expected shared Wasm linear memory.");
  return buffer;
}

/** Registry builds resolve each raw Wasm asset's import to its sibling memory module. */
function memorySpecifier(module: WebAssembly.Module): string {
  const imports = WebAssembly.Module.imports(module);
  const entry = imports[0];
  if (
    imports.length !== 1 || entry?.kind !== "memory" || entry.name !== "memory" ||
    !["env", "./memory-scalar.ts", "./memory-simd.ts", "./memory-scalar.js", "./memory-simd.js"].includes(entry.module)
  ) throw new TypeError("The Wasm module must import its shared memory.");
  return entry.module;
}

function instantiate(module: WebAssembly.Module, memory: WebAssembly.Memory, operation: string, specifier: string) {
  const { exports } = new WebAssembly.Instance(module, { [specifier]: { memory } });
  const arena = exports as unknown as ExportsType;
  if (
    arena.opfs_abi_version?.() !== WASM_ABI_VERSION || typeof exports[operation] !== "function" ||
    typeof arena.opfs_alloc !== "function" || typeof arena.__wasm_init_tls !== "function" ||
    !(arena.__stack_pointer instanceof WebAssembly.Global) ||
    !(arena.__tls_align instanceof WebAssembly.Global) || !(arena.__tls_size instanceof WebAssembly.Global)
  ) {
    throw new TypeError("Invalid shared Wasm module or missing operation.");
  }
  return { exports, arena };
}

/** Instantiate a lane on its own stack and initialize its exclusively owned TLS. */
export function openSharedLane({ module, memory, stack, tls }: SharedLaneType, operation: string) {
  const { exports, arena } = instantiate(module, memory, operation, memorySpecifier(module));
  arena.__stack_pointer.value = stack;
  arena.__wasm_init_tls(tls);
  return exports;
}

/** Only the owner allocates shared lane regions. Discard the entire memory if a worker is interrupted. */
export function createSharedArena(module: WebAssembly.Module, operation: string) {
  if (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false) {
    throw new TypeError("Shared Wasm requires SharedArrayBuffer and an isolated browser context.");
  }
  const specifier = memorySpecifier(module);
  const memory = createSharedMemory();
  const { arena } = instantiate(module, memory, operation, specifier);
  const tlsSize = Math.max(1, Number(arena.__tls_size.value));
  const tlsAlign = Math.max(1, Number(arena.__tls_align.value));
  if (
    !Number.isSafeInteger(tlsSize) || !Number.isSafeInteger(tlsAlign) ||
    tlsAlign > memory.buffer.byteLength || tlsSize > memory.buffer.byteLength || (tlsAlign & (tlsAlign - 1)) !== 0
  ) throw new TypeError("Invalid shared Wasm thread-local layout.");

  function allocate(length: number, alignment: number): number {
    const address = arena.opfs_alloc(Math.max(length, 1) + alignment - 1) >>> 0;
    if (!address) throw new RangeError("Shared Wasm could not allocate an arena region.");
    return Math.ceil(address / alignment) * alignment;
  }

  function lane(): SharedLaneType {
    return { module, memory, stack: allocate(stackBytes, 16) + stackBytes, tls: allocate(tlsSize, tlsAlign) };
  }

  return {
    memory,
    allocate,
    lane,
    // The allocator can consume up to alignment minus one bytes in each region.
    laneBytes: stackBytes + 15 + tlsSize + tlsAlign - 1,
  };
}
