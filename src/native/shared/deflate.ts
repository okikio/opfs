/** The imported-memory Wasm ABI for one DEFLATE operation. @module */
import { fixedBatchBlocks, fixedBatchCapacity, fixedRecords } from "../../codec/match.ts";
import { fixedWritten } from "../deflate.ts";
import { WASM_ABI_VERSION } from "../wasm.ts";

/** These limits match the shipped Wasm linker configuration. */
const initialPages = 256;
const maximumPages = 4096;
const stackBytes = 1024 * 1024;

interface ExportsType {
  readonly __stack_pointer: WebAssembly.Global;
  readonly __tls_align: WebAssembly.Global;
  readonly __tls_size: WebAssembly.Global;
  __wasm_init_tls(address: number): void;
  opfs_abi_version(): number;
  opfs_alloc(bytes: number): number;
  opfs_deflate_fixed_prepare(input: number, length: number, flags: number, output: number, capacity: number): number;
}

/** Addresses are assigned once per lane and borrowed only by its dedicated Worker. */
export interface SharedDeflateLaneType {
  readonly module: WebAssembly.Module;
  readonly memory: WebAssembly.Memory;
  readonly input: number;
  readonly length: number;
  readonly output: number;
  readonly stack: number;
  readonly tls: number;
  readonly state: number;
}

/** The first job carries the shared lane. Each later job reuses it in that Worker. */
export interface SharedDeflateJobType {
  readonly shared: true;
  readonly job: number;
  readonly offset: number;
  readonly length: number;
  readonly final: boolean;
  readonly lane?: SharedDeflateLaneType;
}

export interface SharedDeflateReplyType {
  readonly job: number;
  readonly written: number;
}

function instantiate(module: WebAssembly.Module, memory: WebAssembly.Memory): ExportsType {
  const exports = new WebAssembly.Instance(module, { env: { memory } }).exports as unknown as ExportsType;
  if (
    exports.opfs_abi_version?.() !== WASM_ABI_VERSION ||
    typeof exports.opfs_deflate_fixed_prepare !== "function" ||
    typeof exports.opfs_alloc !== "function" ||
    typeof exports.__wasm_init_tls !== "function" ||
    !(exports.__stack_pointer instanceof WebAssembly.Global) ||
    !(exports.__tls_align instanceof WebAssembly.Global) ||
    !(exports.__tls_size instanceof WebAssembly.Global)
  ) {
    throw new TypeError("Invalid shared DEFLATE Wasm module.");
  }
  return exports;
}

function sharedBuffer(memory: WebAssembly.Memory): SharedArrayBuffer {
  const buffer: unknown = memory.buffer;
  if (!(buffer instanceof SharedArrayBuffer)) throw new TypeError("Expected shared Wasm linear memory.");
  return buffer;
}

function control(lane: SharedDeflateLaneType): Int32Array<SharedArrayBuffer> {
  return new Int32Array(sharedBuffer(lane.memory), lane.state, 2);
}

/**
 * Allocate input, job registers and disjoint stacks, TLS and output before publishing work. A published
 * input span remains immutable until every lane has replied.
 * The arena belongs to one encode. Drop it as a unit after stopping the workers, without freeing ranges that
 * a terminated Worker might still hold. No lane allocates or grows memory during batch preparation.
 */
export function createDeflateArena(module: WebAssembly.Module, length: number, count: number) {
  if (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false) {
    throw new TypeError("Shared Wasm requires SharedArrayBuffer and an isolated browser context.");
  }
  const imports = WebAssembly.Module.imports(module);
  if (
    imports.length !== 1 || imports[0]?.kind !== "memory" || imports[0].module !== "env" || imports[0].name !== "memory"
  ) {
    throw new TypeError("The DEFLATE Wasm module must import its shared memory.");
  }
  const memory = new WebAssembly.Memory({ initial: initialPages, maximum: maximumPages, shared: true });
  const host = instantiate(module, memory);
  const tlsSize = Math.max(1, Number(host.__tls_size.value));
  const tlsAlign = Math.max(1, Number(host.__tls_align.value));
  if (
    !Number.isSafeInteger(tlsSize) || !Number.isSafeInteger(tlsAlign) ||
    tlsAlign > memory.buffer.byteLength || tlsSize > memory.buffer.byteLength || (tlsAlign & (tlsAlign - 1)) !== 0
  ) {
    throw new TypeError("Invalid shared Wasm thread-local layout.");
  }
  const allocate = (length: number, alignment: number) => {
    const address = host.opfs_alloc(length + alignment - 1) >>> 0;
    if (!address) throw new RangeError("Shared Wasm could not allocate a DEFLATE lane.");
    return Math.ceil(address / alignment) * alignment;
  };

  const input = allocate(Math.max(length, 1), 16);
  const lanes: SharedDeflateLaneType[] = Array.from({ length: count }, () => ({
    module,
    memory,
    input,
    length,
    stack: allocate(stackBytes, 16) + stackBytes,
    tls: allocate(tlsSize, tlsAlign),
    output: allocate(fixedBatchCapacity, 16),
    state: allocate(8, 4),
  }));
  // Take this view after the last allocation, which may grow the shared memory.
  const snapshot = new Uint8Array(sharedBuffer(memory), input, length);
  return { snapshot, lanes };
}

/** Publish the ready flag after the input is written. The Worker acquires it before reading input. */
export function publishDeflateJob(
  lane: SharedDeflateLaneType,
  job: Omit<SharedDeflateJobType, "shared" | "lane">,
  initial: boolean,
): SharedDeflateJobType {
  const state = control(lane);
  Atomics.store(state, 1, 0);
  Atomics.store(state, 0, 1);
  return initial ? { ...job, shared: true, lane } : { ...job, shared: true };
}

/** Acquire a completed extent before reading it. Copy it once so the next job can reuse the lane. */
export function readDeflateJob(
  lane: SharedDeflateLaneType,
  { written }: SharedDeflateReplyType,
  size: number,
  final: boolean,
) {
  if (Atomics.load(control(lane), 1) !== written) {
    throw new TypeError("The shared DEFLATE Worker did not publish its result.");
  }
  const length = fixedWritten(written, fixedBatchCapacity);
  const packet = new Uint8Array(lane.memory.buffer, lane.output, length).slice();
  return fixedRecords(packet, size, fixedBatchBlocks(size, final));
}

/** Give this Worker its own stack and TLS even though the initial module and memory are shared. */
export function openDeflateLane(lane: SharedDeflateLaneType) {
  const exports = instantiate(lane.module, lane.memory);
  exports.__stack_pointer.value = lane.stack;
  exports.__wasm_init_tls(lane.tls);
  const state = control(lane);
  let previous = -1;
  return ({ job, offset, length, final }: SharedDeflateJobType): SharedDeflateReplyType => {
    fixedBatchBlocks(length, final);
    if (
      !Number.isSafeInteger(job) || job <= previous || !Number.isSafeInteger(offset) ||
      offset < 0 || length > lane.length - offset ||
      Atomics.exchange(state, 0, 0) !== 1 || Atomics.load(state, 1) !== 0
    ) {
      throw new TypeError("The shared DEFLATE Worker received a job out of sequence.");
    }
    previous = job;
    const flags = Number(final) | (Number(job === 0) << 1);
    const written = exports.opfs_deflate_fixed_prepare(
      lane.input + offset,
      length,
      flags,
      lane.output,
      fixedBatchCapacity,
    );
    // The candidate bytes become visible to the owner before the completion message.
    Atomics.store(state, 1, written);
    return { job, written };
  };
}
