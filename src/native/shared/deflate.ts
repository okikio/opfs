/** The imported-memory Wasm ABI for one DEFLATE operation. @module */
import { fixedBatchBlocks, fixedBatchCapacity, fixedRecords } from "../../codec/match.ts";
import { fixedWritten } from "../deflate.ts";
import { createSharedArena, openSharedLane, sharedBuffer, type SharedLaneType } from "./arena.ts";

const operation = "opfs_deflate_fixed_prepare";
const dictionaryOperation = "opfs_deflate_fixed_dictionary_prepare";
type Prepare = (input: number, length: number, flags: number, output: number, capacity: number) => number;
type PrepareDictionary = (
  input: number,
  length: number,
  flags: number,
  history: number,
  historyLength: number,
  output: number,
  capacity: number,
) => number;

/** Addresses are assigned once per lane and borrowed only by its dedicated Worker. */
export interface SharedDeflateLaneType extends SharedLaneType {
  readonly input: number;
  readonly length: number;
  readonly output: number;
  readonly state: number;
  readonly history?: { readonly address: number; readonly length: number };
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

function control(lane: SharedDeflateLaneType): Int32Array<SharedArrayBuffer> {
  return new Int32Array(sharedBuffer(lane.memory), lane.state, 2);
}

/**
 * Allocate input, job registers and disjoint stacks, TLS and output before publishing work. A published
 * input span remains immutable until every lane has replied.
 * The arena belongs to one encode. Drop it as a unit after stopping the workers, without freeing ranges that
 * a terminated Worker might still hold. No lane allocates or grows memory during batch preparation.
 */
export function createDeflateArena(module: WebAssembly.Module, length: number, count: number, history?: Uint8Array) {
  const { memory, allocate, lane } = createSharedArena(module, operation);
  const input = allocate(length, 16);
  const preset = history?.length ? { address: allocate(history.length, 16), length: history.length } : undefined;
  const lanes: SharedDeflateLaneType[] = Array.from({ length: count }, (_, index) => ({
    ...lane(),
    input,
    length,
    output: allocate(fixedBatchCapacity, 16),
    state: allocate(8, 4),
    ...(index === 0 && preset ? { history: preset } : {}),
  }));
  // Take this view after the last allocation, which may grow the shared memory.
  const buffer = sharedBuffer(memory);
  // Only lane zero receives this read-only region and only its first job can consume it.
  if (preset && history) new Uint8Array(buffer, preset.address, preset.length).set(history);
  const snapshot = new Uint8Array(buffer, input, length);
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
  const exports = openSharedLane(lane, operation);
  if (lane.history && typeof exports[dictionaryOperation] !== "function") {
    throw new TypeError("This shared Wasm build does not expose preset zlib batches.");
  }
  const prepare = exports[operation] as Prepare;
  const prepareDictionary = exports[dictionaryOperation] as PrepareDictionary;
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
    const history = job === 0 ? lane.history : undefined;
    const written = history
      ? prepareDictionary(
        lane.input + offset,
        length,
        flags,
        history.address,
        history.length,
        lane.output,
        fixedBatchCapacity,
      )
      : prepare(lane.input + offset, length, flags, lane.output, fixedBatchCapacity);
    // The candidate bytes become visible to the owner before the completion message.
    Atomics.store(state, 1, written);
    return { job, written };
  };
}
