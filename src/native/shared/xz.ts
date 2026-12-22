/** Bounded, verified XZ range reads sharing one imported Wasm memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { close } from "../../close.ts";
import { FormatError } from "../../format/error.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { admitXz, checkXzStatus, maxXzBufferedOutputBytes } from "../xz.ts";
import { createSharedArena, openSharedLane, sharedBuffer, type SharedLaneType } from "./arena.ts";

export type { DedicatedWorkerType, WorkerMessageScope } from "../../worker/request.ts";

const operation = "opfs_xz_read";
const maxRanges = 4;
type Read = (input: number, length: number, offset: bigint, output: number, capacity: number) => number;

/** A range in the uncompressed XZ stream. */
export interface XzRangeType {
  /** Zero-based byte offset in the decoded member or stream. */
  readonly offset: number;
  /** Number of decoded bytes to return after the offset. */
  readonly length: number;
}

/** A compiled imported-memory kernel, Worker factory and cancellation policy for XZ ranges. */
export interface SharedXzOptionsType {
  /** Compiled scalar or SIMD module that imports shared memory. */
  readonly module: WebAssembly.Module;
  /** A new trusted dedicated Worker serving one range. The call owns its termination. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Time from posting a range until its verified reply. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
  /** Optional cancellation signal owned by the caller. */
  readonly signal?: AbortSignal;
}

/** Only the reader creates jobs. A dedicated lane borrows these nonoverlapping spans for one call. */
interface JobType extends SharedLaneType {
  readonly kind: "xz-range";
  readonly index: number;
  readonly input: number;
  readonly inputLength: number;
  readonly range: XzRangeType;
  readonly output: number;
  readonly state: number;
}

interface ReplyType {
  readonly index: number;
  readonly status?: number;
}

/** Install a one-shot XZ service on a Worker that trusts its dedicated owner and Wasm module. */
export function serveSharedXzWorker(scope: WorkerMessageScope): () => void {
  const stop = () => scope.removeEventListener("message", receive);
  const receive = ({ data }: MessageEvent<JobType>) => {
    if (data?.kind !== "xz-range") return;
    stop();
    try {
      const state = new Int32Array(sharedBuffer(data.memory), data.state, 2);
      if (Atomics.exchange(state, 0, 0) !== 1) throw new TypeError("The XZ range was not published.");
      const read = openSharedLane(data, operation)[operation] as Read;
      const status = read(data.input, data.inputLength, BigInt(data.range.offset), data.output, data.range.length);
      // Publish the Rust status and destination before the owner copies any bytes.
      Atomics.store(state, 0, status);
      Atomics.store(state, 1, 1);
      scope.postMessage({ index: data.index, status } satisfies ReplyType);
    } catch {
      scope.postMessage({ index: data.index } satisfies ReplyType);
    }
  };
  scope.addEventListener("message", receive);
  return stop;
}

/**
 * Verify one to four ranges against an in-memory indexed XZ stream. Output follows request order and
 * each result has its own buffer. Rust verifies complete selected blocks before returning a range.
 *
 * Keep the input stable while the call snapshots it, including when the input itself is shared.
 * The original stays attached. The owning call discards the entire arena after any failure or cancellation.
 */
export async function readSharedXz(
  source: Uint8Array,
  ranges: readonly XzRangeType[],
  { module, createWorker, replyTimeoutMs = 30_000, signal }: SharedXzOptionsType,
): Promise<Uint8Array<ArrayBuffer>[]> {
  signal?.throwIfAborted();
  if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > maxRanges) {
    throw new RangeError("A shared XZ read needs one to four ranges.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid XZ Worker reply timeout.");
  }
  const bytes = admitXz(source, 0, 0);
  let outputLength = 0;
  const selection = Array.from(ranges, ({ offset, length }) => {
    admitXz(bytes, offset, length);
    outputLength += length;
    if (outputLength > maxXzBufferedOutputBytes) {
      throw new FormatError("budget-exceeded", "Shared XZ output exceeds the buffered profile.");
    }
    return { offset, length };
  });
  const { memory, allocate, lane } = createSharedArena(module, operation);
  const input = allocate(bytes.length, 16);
  const jobs: JobType[] = selection.map((range, index) => ({
    ...lane(),
    kind: "xz-range",
    index,
    input,
    inputLength: bytes.length,
    range,
    output: allocate(range.length, 16),
    state: allocate(8, 4),
  }));
  new Uint8Array(sharedBuffer(memory), input, bytes.length).set(bytes);

  const lifetime = new AbortController();
  const abort = () => lifetime.abort(signal?.reason);
  const workers: DedicatedWorkerType[] = [];
  const failures: unknown[] = [];
  const outputs: Uint8Array<ArrayBuffer>[] = [];
  signal?.addEventListener("abort", abort, { once: true });
  try {
    // Finish acquiring endpoints before any promise can reject. Also own an endpoint returned by a factory that aborts.
    signal?.throwIfAborted();
    while (workers.length < jobs.length) {
      const worker = createWorker();
      if (workers.includes(worker)) throw new TypeError("Each XZ range needs its own Worker.");
      workers.push(worker);
      lifetime.signal.throwIfAborted();
    }
    await Promise.all(jobs.map((job, index) => {
      const state = new Int32Array(sharedBuffer(memory), job.state, 2);
      Atomics.store(state, 1, 0);
      Atomics.store(state, 0, 1);
      return requestWorker(workers[index]!, job, "XZ", lifetime.signal, replyTimeoutMs, (data: ReplyType) => {
        if (data?.index !== index || Atomics.load(state, 1) !== 1 || Atomics.load(state, 0) !== data.status) {
          throw new TypeError("Invalid XZ Worker reply.");
        }
        checkXzStatus(data.status);
      });
    }));
    lifetime.signal.throwIfAborted();
    // Rust allocations can grow memory during the read. Fetch its current view and publish only a complete batch.
    const buffer = sharedBuffer(memory);
    for (const job of jobs) outputs.push(new Uint8Array(buffer, job.output, job.range.length).slice());
  } catch (reason) {
    failures.push(reason);
  } finally {
    lifetime.abort(failures[0]);
    signal?.removeEventListener("abort", abort);
    const released = await Promise.allSettled(workers.map(async (worker) => worker.terminate()));
    for (const result of released) if (result.status === "rejected") failures.push(result.reason);
    await close([], failures);
  }
  signal?.throwIfAborted();
  return outputs;
}
