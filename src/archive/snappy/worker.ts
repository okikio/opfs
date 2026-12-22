/** Dedicated Snappy packet Workers over transfer or ordinary shared input. @module */
import type { Native } from "../../native/types.ts";
import type { ByteSource } from "../../source.ts";
import { type DedicatedWorkerType, requestWorker, type WorkerMessageScope } from "../../worker/request.ts";
import { snappyChunkBytes } from "./frame.ts";
import { checkSnappyWorkerPacket, type SnappyWorkerOptionsType, writeOrderedSnappy } from "./ordered.ts";
import { createSnappyPacketWriter, type SnappyStrategyType } from "./write.ts";

export type { SnappyWorkerOptionsType } from "./ordered.ts";
export type { WorkerMessageScope } from "../../worker/request.ts";

const kind = "snappy-write-packet";
const stateBytes = Int32Array.BYTES_PER_ELEMENT;
// The producer publishes once, the Worker borrows the span while running, then the owner may reuse it.
const idle = 0, published = 1, running = 2, complete = 3;

/** Encoder owned by the endpoint. Its stop callback disposes it when the kernel is disposable. */
export type SnappyWorkerKernelType = Pick<Native, "writeSnappyChunk"> & Partial<Disposable>;
/** Encoder implementation selected when the Worker initializes. */
export type SnappyWorkerBackendType = "portable" | "wasm";

/** The factory supplies the handler for the selected backend. Plain input can transfer or use shared storage. */
export interface SnappyWriteWorkerOptionsType extends SnappyWorkerOptionsType {
  /** Select the portable encoder by default, or require an initialized Wasm encoder. */
  readonly backend?: SnappyWorkerBackendType;
  /** Transfer an owned snapshot by default or share a stable input span with the Worker. */
  readonly transport?: "transfer" | "shared";
}

interface JobType {
  readonly kind: typeof kind;
  readonly sequence: number;
  readonly strategy: SnappyStrategyType;
  readonly backend: SnappyWorkerBackendType;
  readonly input: Uint8Array;
}

interface ReplyType {
  readonly sequence: number;
  readonly packet?: Uint8Array<ArrayBuffer>;
}

/** Read the state word that precedes the input. Transfer mode has no shared state word. */
function inputControl(input: Uint8Array): Int32Array | undefined {
  if (input.buffer instanceof ArrayBuffer && input.byteOffset === 0 && input.byteLength === input.buffer.byteLength) {
    return undefined;
  }
  if (
    typeof SharedArrayBuffer === "function" && input.buffer instanceof SharedArrayBuffer &&
    input.byteOffset === stateBytes && input.buffer.byteLength === stateBytes + snappyChunkBytes
  ) return new Int32Array(input.buffer, 0, 1);
  throw new TypeError("Invalid Snappy Worker input storage.");
}

/** Register one dedicated Worker endpoint. The host owns sequencing and the frame identifier. */
export function serveSnappyWriteWorker(
  scope: WorkerMessageScope,
  initialize?: () => SnappyWorkerKernelType | Promise<SnappyWorkerKernelType>,
): () => void {
  let backend: SnappyWorkerBackendType | undefined;
  let strategy: SnappyStrategyType | undefined;
  let kernels: SnappyWorkerKernelType | undefined;
  let portable: ReturnType<typeof createSnappyPacketWriter> | undefined;
  let busy = false, stopped = false, sequence = 0;
  async function receive({ data }: MessageEvent<JobType>): Promise<void> {
    if (stopped || data?.kind !== kind) return;
    if (busy) {
      scope.postMessage({ sequence: data.sequence } satisfies ReplyType);
      return;
    }
    busy = true;
    try {
      const { input } = data;
      if (
        data.sequence !== sequence || (data.strategy !== "fast" && data.strategy !== "stored") ||
        (data.backend !== "portable" && data.backend !== "wasm") ||
        (strategy !== undefined && strategy !== data.strategy) || (backend !== undefined && backend !== data.backend) ||
        !(input instanceof Uint8Array) || !input.length || input.length > snappyChunkBytes
      ) throw new TypeError("Invalid Snappy writer Worker request.");
      strategy = data.strategy;
      backend = data.backend;
      const state = inputControl(input);
      if (state && Atomics.compareExchange(state, 0, published, running) !== published) {
        throw new TypeError("Snappy shared input was not published.");
      }

      let packet: Uint8Array<ArrayBuffer>;
      if (backend === "wasm") {
        if (!kernels) {
          const loaded = await initialize?.();
          if (stopped) {
            loaded?.[Symbol.dispose]?.();
            return;
          }
          kernels = loaded;
        }
        if (!kernels?.writeSnappyChunk) throw new TypeError("Missing private Wasm packet writer.");
        packet = kernels.writeSnappyChunk(strategy, input);
      } else {
        portable ??= createSnappyPacketWriter(snappyChunkBytes, strategy);
        packet = portable(input, () => {});
      }
      if (state) Atomics.store(state, 0, complete);
      sequence++;
      scope.postMessage({ sequence: data.sequence, packet } satisfies ReplyType, [packet.buffer]);
    } catch {
      if (!stopped) scope.postMessage({ sequence: data.sequence } satisfies ReplyType);
    } finally {
      busy = false;
    }
  }
  scope.addEventListener("message", receive);
  return () => {
    stopped = true;
    scope.removeEventListener("message", receive);
    kernels?.[Symbol.dispose]?.();
    kernels = undefined;
  };
}

/** Write in frame order using portable or private Wasm Workers on transfer or ordinary shared input. */
export function writeSnappyWorkers(
  source: ByteSource,
  { backend = "portable", transport = "transfer", ...options }: SnappyWriteWorkerOptionsType,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  if ((backend !== "portable" && backend !== "wasm") || (transport !== "transfer" && transport !== "shared")) {
    throw new TypeError("Invalid Snappy writer Worker options.");
  }
  if (transport === "shared" && (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false)) {
    throw new TypeError("Shared Snappy input requires SharedArrayBuffer and an isolated browser context.");
  }
  return writeOrderedSnappy(
    source,
    options,
    (create, workers, strategy, timeout, signal) =>
      Array.from({ length: workers }, () => {
        let worker: DedicatedWorkerType | undefined;
        let shared: SharedArrayBuffer | undefined;
        let sequence = 0;
        return {
          step(plain) {
            signal.throwIfAborted();
            worker ??= create();
            signal.throwIfAborted();
            const length = plain.length;
            if (transport === "shared") shared ??= new SharedArrayBuffer(stateBytes + snappyChunkBytes);
            const input = shared ? new Uint8Array(shared, stateBytes, length) : new Uint8Array(length);
            const state = inputControl(input);
            if (state && Atomics.load(state, 0) !== idle) throw new TypeError("The Snappy shared input is busy.");
            input.set(plain);
            if (state) Atomics.store(state, 0, published);
            const index = sequence++;
            const job = { kind, sequence: index, strategy, backend, input } satisfies JobType;
            return requestWorker(worker, job, "Snappy writer", signal, timeout, (reply: ReplyType) => {
              if (reply?.sequence !== index || (state && Atomics.load(state, 0) !== complete)) {
                throw new TypeError("Invalid Snappy writer Worker reply.");
              }
              const packet = checkSnappyWorkerPacket(reply.packet, length, strategy);
              if (state) Atomics.store(state, 0, idle);
              return packet;
            }, state ? [] : [input.buffer as ArrayBuffer]);
          },
          close() {
            worker?.terminate();
            worker = undefined;
            shared = undefined;
          },
        };
      }),
  );
}
