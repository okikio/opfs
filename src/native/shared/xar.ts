/** Read buffered XAR members in dedicated lanes of one imported-memory Wasm arena. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { serveXarBatchLane } from "../../archive/xar/batch-worker.ts";
import { close } from "../../close.ts";
import { FormatError } from "../../format/error.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import {
  admitXar,
  admitXarIndex,
  checkXarStatus,
  maxXarBufferedOutputBytes,
  maxXarIndexBytes,
  xarIndex,
  xarIndexSize,
  type XarIndexType,
  xarReceiptBytes,
  xarSelection,
  type XarSelectionType,
} from "../xar.ts";
import { createSharedArena, openSharedLane, sharedBuffer, type SharedLaneType } from "./arena.ts";
import { sharedXarBatchBackend } from "./xar-positional.ts";

export type { DedicatedWorkerType, WorkerMessageScope } from "../../worker/request.ts";
export type { XarSelectionType } from "../xar.ts";

const operation = "opfs_xar_read";
const kind = "xar-read";
const indexKind = "xar-index";
const indexOperation = "opfs_xar_index";
const maxLanes = 4;
const stateBytes = 2 * Int32Array.BYTES_PER_ELEMENT;
type Read = (
  input: number,
  inputLength: number,
  path: number,
  pathLength: number,
  offset: bigint,
  output: number,
  length: number,
  flags: number,
  receipt: number,
) => number;

interface LaneJob extends SharedLaneType {
  readonly index: number;
  readonly input: number;
  readonly inputLength: number;
  readonly output: number;
  readonly state: number;
}

interface JobType extends LaneJob {
  readonly kind: typeof kind;
  readonly path: number;
  readonly pathLength: number;
  readonly offset: number;
  readonly length: number;
  readonly flags: number;
  readonly receipt: number;
}

type IndexJob = LaneJob & { readonly kind: typeof indexKind };

interface ReplyType {
  readonly kind: typeof kind | typeof indexKind;
  readonly index: number;
  readonly status?: number;
}

/** A decoded byte range in one named member. */
export interface SharedXarRangeType {
  /** Archive path used to select the member. */
  readonly path: string;
  /** Name of an extended attribute to read in place of the main payload. */
  readonly attribute?: string;
  /** Zero-based byte offset in the decoded member or stream. */
  readonly offset: number;
  /** Number of decoded bytes to return after the offset. */
  readonly length: number;
}

/** Options for selections from an imported-memory Wasm build. */
export interface SharedXarOptionsType {
  /** Compiled kernel that imports shared Wasm memory. Compile it before creating the lanes. */
  readonly module: WebAssembly.Module;
  /** Return a fresh dedicated Worker serving XAR. The read owns termination. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Defaults to true. The TOC digest is always verified when declared. */
  readonly verify?: boolean;
  /** Defaults to 30 seconds, including Worker startup. */
  readonly replyTimeoutMs?: number;
  /** Optional cancellation signal owned by the caller. */
  readonly signal?: AbortSignal;
}

/** Install a one-shot service on a dedicated Worker that trusts its owner and module. */
export function serveSharedXarWorker(scope: WorkerMessageScope): () => void {
  const stopBatch = serveXarBatchLane(scope, sharedXarBatchBackend);
  const stop = () => {
    scope.removeEventListener("message", receive);
    stopBatch();
  };
  const receive = ({ data }: MessageEvent<JobType | IndexJob>) => {
    if (data?.kind !== kind && data?.kind !== indexKind) return;
    stop();
    try {
      const { memory, input, inputLength, output } = data;
      const state = new Int32Array(sharedBuffer(memory), data.state, 2);
      // Acquire the owner's initialized inputs before calling into Rust.
      if (Atomics.exchange(state, 0, 0) !== 1) throw new TypeError("The XAR selection was not published.");
      let status: number;
      if (data.kind === indexKind) {
        const index = openSharedLane(data, indexOperation)[indexOperation] as (
          input: number,
          length: number,
          output: number,
          capacity: number,
        ) => number;
        status = index(input, inputLength, output, maxXarIndexBytes);
      } else {
        const { path, pathLength, offset, length, flags, receipt } = data;
        const read = openSharedLane(data, operation)[operation] as Read;
        status = read(input, inputLength, path, pathLength, BigInt(offset), output, length, flags, receipt);
      }
      // Publish the status and output before notifying the owner.
      Atomics.store(state, 0, status);
      Atomics.store(state, 1, 1);
      scope.postMessage({ kind: data.kind, index: data.index, status } satisfies ReplyType);
    } catch {
      scope.postMessage({ kind: data.kind, index: data.index } satisfies ReplyType);
    }
  };
  scope.addEventListener("message", receive);
  return stop;
}

/**
 * Inspect the verified XAR index in one imported-memory Wasm lane. Only the
 * returned metadata survives termination of the dedicated Worker and its arena.
 */
export async function indexSharedXar(
  source: Uint8Array,
  { module, createWorker, replyTimeoutMs = 30_000, signal = new AbortController().signal }: Omit<
    SharedXarOptionsType,
    "verify"
  >,
): Promise<XarIndexType> {
  signal.throwIfAborted();
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid XAR Worker reply timeout.");
  }
  const bytes = admitXarIndex(source);
  const { memory, allocate, lane } = createSharedArena(module, indexOperation);
  const job: IndexJob = {
    ...lane(),
    kind: indexKind,
    index: 0,
    input: allocate(bytes.length, 16),
    inputLength: bytes.length,
    output: allocate(maxXarIndexBytes, 16),
    state: allocate(stateBytes, Int32Array.BYTES_PER_ELEMENT),
  };
  const ready = sharedBuffer(memory);
  new Uint8Array(ready, job.input, bytes.length).set(bytes);
  const state = new Int32Array(ready, job.state, 2);
  Atomics.store(state, 1, 0);
  Atomics.store(state, 0, 1);

  const worker = createWorker();
  const failures: unknown[] = [];
  try {
    const length = await requestWorker(worker, job, "XAR", signal, replyTimeoutMs, (reply: ReplyType) => {
      if (
        reply?.kind !== indexKind || reply.index !== 0 || Atomics.load(state, 1) !== 1 ||
        Atomics.load(state, 0) !== reply.status
      ) {
        throw new TypeError("Invalid XAR Worker index reply.");
      }
      return xarIndexSize(reply.status);
    });
    signal.throwIfAborted();
    // Text decoders require ordinary memory. Copy only the committed packet.
    return xarIndex(new Uint8Array(sharedBuffer(memory), job.output, length).slice());
  } catch (reason) {
    failures.push(reason);
    throw reason;
  } finally {
    await close([() => worker.terminate()], failures);
    signal.throwIfAborted();
  }
}

/**
 * Read one named XAR member in shared Wasm memory and return owned bytes.
 * Keep the source stable while the call snapshots it. The source stays attached.
 * The dedicated Worker and the full arena are retired on success or failure.
 */
export async function readSharedXar(
  source: Uint8Array,
  path: string,
  offset: number,
  length: number,
  options: SharedXarOptionsType & { readonly attribute?: string },
): Promise<XarSelectionType> {
  const { attribute } = options;
  const [selection] = await readSharedXarBatch(source, [{
    path,
    offset,
    length,
    ...(attribute === undefined ? {} : { attribute }),
  }], options);
  return selection!;
}

/**
 * Read one to four named ranges in one shared arena. The input is snapshotted
 * once and each lane owns its stack, TLS, path, output, and receipt. The batch
 * returns owned selections in request order only after every lane succeeds.
 * Keep the source stable until its snapshot has been taken.
 */
export async function readSharedXarBatch(
  source: Uint8Array,
  ranges: readonly SharedXarRangeType[],
  {
    module,
    createWorker,
    verify = true,
    replyTimeoutMs = 30_000,
    signal,
  }: SharedXarOptionsType,
): Promise<XarSelectionType[]> {
  signal?.throwIfAborted();
  if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > maxLanes) {
    throw new RangeError("A shared XAR read needs one to four ranges.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid XAR Worker reply timeout.");
  }
  let totalOutput = 0;
  const selections = Array.from(ranges, ({ path, offset, length, attribute }) => {
    const { bytes, key, flags } = admitXar(source, path, offset, length, {
      verify,
      ...(attribute === undefined ? {} : { attribute }),
    });
    totalOutput += length;
    if (totalOutput > maxXarBufferedOutputBytes) {
      throw new FormatError("budget-exceeded", "Shared XAR output exceeds the buffered profile.");
    }
    return { bytes, key, offset, length, flags };
  });
  const bytes = selections[0]!.bytes;
  const { memory, allocate, lane } = createSharedArena(module, operation);
  const input = allocate(bytes.length, 16);
  const jobs: JobType[] = selections.map(({ key, offset, length, flags }, index) => ({
    ...lane(),
    kind,
    index,
    input,
    inputLength: bytes.length,
    path: allocate(key.length, 16),
    pathLength: key.length,
    offset,
    length,
    flags,
    output: allocate(length, 16),
    receipt: allocate(xarReceiptBytes, 4),
    state: allocate(stateBytes, Int32Array.BYTES_PER_ELEMENT),
  }));
  const ready = sharedBuffer(memory);
  new Uint8Array(ready, input, bytes.length).set(bytes);
  for (const job of jobs) new Uint8Array(ready, job.path, job.pathLength).set(selections[job.index]!.key);

  const lifetime = new AbortController();
  const pending = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const workers: DedicatedWorkerType[] = [];
  const failures: unknown[] = [];
  try {
    // Acquire every endpoint before posting. A factory may abort while returning a Worker.
    pending.throwIfAborted();
    while (workers.length < jobs.length) {
      const worker = createWorker();
      if (workers.includes(worker)) throw new TypeError("Each XAR range needs its own Worker.");
      workers.push(worker);
      pending.throwIfAborted();
    }
    const statuses = await Promise.all(jobs.map((job) => {
      const state = new Int32Array(ready, job.state, 2);
      Atomics.store(state, 1, 0);
      Atomics.store(state, 0, 1);
      return requestWorker(workers[job.index]!, job, "XAR", pending, replyTimeoutMs, (reply: ReplyType) => {
        if (
          reply?.kind !== kind || reply.index !== job.index || Atomics.load(state, 1) !== 1 ||
          Atomics.load(state, 0) !== reply.status
        ) {
          throw new TypeError("Invalid XAR Worker reply.");
        }
        checkXarStatus(reply.status);
        return reply.status;
      });
    }));
    pending.throwIfAborted();
    // Rust may grow memory. Reacquire the buffer after the acquire load.
    const buffer = sharedBuffer(memory);
    return jobs.map((job) =>
      xarSelection(
        statuses[job.index]!,
        new Uint8Array(buffer, job.receipt, xarReceiptBytes),
        new Uint8Array(buffer, job.output, job.length).slice(),
      )
    );
  } catch (reason) {
    failures.push(reason);
    throw reason;
  } finally {
    lifetime.abort(failures[0]);
    await close(workers.map((worker) => () => worker.terminate()), failures);
    signal?.throwIfAborted();
  }
}
