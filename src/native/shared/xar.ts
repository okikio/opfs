/** Read a buffered XAR member in one imported-memory Wasm lane. @module */
import { close } from "../../close.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { admitXar, checkXarStatus, xarReceiptBytes, xarSelection, type XarSelectionType } from "../xar.ts";
import { createSharedArena, openSharedLane, sharedBuffer, type SharedLaneType } from "./arena.ts";

const operation = "opfs_xar_read";
const kind = "xar-read";
const stateBytes = 2 * Int32Array.BYTES_PER_ELEMENT;
type ScopeType = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage">;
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

interface JobType extends SharedLaneType {
  readonly kind: typeof kind;
  readonly input: number;
  readonly inputLength: number;
  readonly path: number;
  readonly pathLength: number;
  readonly offset: number;
  readonly length: number;
  readonly flags: number;
  readonly output: number;
  readonly receipt: number;
  readonly state: number;
}

interface ReplyType {
  readonly kind: typeof kind;
  readonly status?: number;
}

/** Options for a single selection from an imported-memory Wasm build. */
export interface SharedXarOptionsType {
  readonly module: WebAssembly.Module;
  /** Return a fresh dedicated Worker serving XAR. The read owns termination. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Defaults to true. The TOC digest is always verified when declared. */
  readonly verify?: boolean;
  /** Defaults to 30 seconds, including Worker startup. */
  readonly replyTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Install a one-shot service on a dedicated Worker that trusts its owner and module. */
export function serveSharedXarWorker(scope: ScopeType): () => void {
  const stop = () => scope.removeEventListener("message", receive);
  const receive = ({ data }: MessageEvent<JobType>) => {
    if (data?.kind !== kind) return;
    stop();
    try {
      const { memory, input, inputLength, path, pathLength, offset, output, length, flags, receipt } = data;
      const state = new Int32Array(sharedBuffer(memory), data.state, 2);
      // Acquire the owner's initialized inputs before calling into Rust.
      if (Atomics.exchange(state, 0, 0) !== 1) throw new TypeError("The XAR selection was not published.");
      const read = openSharedLane(data, operation)[operation] as Read;
      const status = read(input, inputLength, path, pathLength, BigInt(offset), output, length, flags, receipt);
      // Publish the status and both output spans before notifying the owner.
      Atomics.store(state, 0, status);
      Atomics.store(state, 1, 1);
      scope.postMessage({ kind, status } satisfies ReplyType);
    } catch {
      scope.postMessage({ kind } satisfies ReplyType);
    }
  };
  scope.addEventListener("message", receive);
  return stop;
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
  {
    module,
    createWorker,
    verify = true,
    replyTimeoutMs = 30_000,
    signal = new AbortController().signal,
  }: SharedXarOptionsType,
): Promise<XarSelectionType> {
  signal.throwIfAborted();
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid XAR Worker reply timeout.");
  }
  const { bytes, key } = admitXar(source, path, offset, length);
  const { memory, allocate, lane } = createSharedArena(module, operation);
  const job: JobType = {
    ...lane(),
    kind,
    input: allocate(bytes.length, 16),
    inputLength: bytes.length,
    path: allocate(key.length, 16),
    pathLength: key.length,
    offset,
    length,
    flags: Number(verify === false),
    output: allocate(length, 16),
    receipt: allocate(xarReceiptBytes, 4),
    state: allocate(stateBytes, Int32Array.BYTES_PER_ELEMENT),
  };
  const ready = sharedBuffer(memory);
  new Uint8Array(ready, job.input, bytes.length).set(bytes);
  new Uint8Array(ready, job.path, key.length).set(key);
  const state = new Int32Array(ready, job.state, 2);
  Atomics.store(state, 0, 1);

  const worker = createWorker();
  const failures: unknown[] = [];
  try {
    const status = await requestWorker(worker, job, "XAR", signal, replyTimeoutMs, (reply: ReplyType) => {
      if (reply?.kind !== kind || Atomics.load(state, 1) !== 1 || Atomics.load(state, 0) !== reply.status) {
        throw new TypeError("Invalid XAR Worker reply.");
      }
      checkXarStatus(reply.status);
      return reply.status;
    });
    signal.throwIfAborted();
    // Rust may grow memory. Reacquire the buffer after the acquire load.
    const buffer = sharedBuffer(memory);
    return xarSelection(
      status,
      new Uint8Array(buffer, job.receipt, xarReceiptBytes),
      new Uint8Array(buffer, job.output, length).slice(),
    );
  } catch (reason) {
    failures.push(reason);
    throw reason;
  } finally {
    await close([() => worker.terminate()], failures);
  }
}
