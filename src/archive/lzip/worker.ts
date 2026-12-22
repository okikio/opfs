/** Write independent Lzip members in dedicated Workers with private encoder state. @module */
import { FormatError } from "../../format/error.ts";
import {
  checkLzipWriteStatus,
  checkLzipWritten,
  lzipMemberInputBytes,
  lzipMinimumBytes,
  lzipWriteCapacity,
} from "../../native/lzip.ts";
import type { Native } from "../../native/types.ts";
import type { ByteSource } from "../../source.ts";
import { type DedicatedWorkerType, requestWorker, type WorkerMessageScope } from "../../worker/request.ts";
import { type LzipWorkerOptionsType, writeOrderedLzip } from "./order.ts";
import { encodeLzipMember } from "./write.ts";

export type { LzipWorkerOptionsType } from "./order.ts";
export type { WorkerMessageScope } from "../../worker/request.ts";

const kind = "lzip-write-member";
const stateBytes = Int32Array.BYTES_PER_ELEMENT;
// The producer publishes once, the Worker borrows the span while running, then the owner may reuse it.
const idle = 0, published = 1, running = 2, complete = 3;

/** Encoder implementation selected when the Worker initializes. */
export type LzipWorkerBackendType = "portable" | "wasm";
/** Encoder owned by the endpoint. Its stop callback disposes it when the kernel is disposable. */
export type LzipWorkerKernelType = Pick<Native, "writeLzipMember"> & Partial<Disposable>;

/** Select the Worker encoder and the way its host lends each input span. */
export interface LzipWriteWorkerOptionsType extends LzipWorkerOptionsType {
  /** The Worker uses TypeScript by default. Select Wasm to require its initializer. */
  readonly backend?: LzipWorkerBackendType;
  /** Transfer an owned input copy by default, or reuse ordinary shared storage. */
  readonly transport?: "transfer" | "shared";
}

interface JobType {
  readonly kind: typeof kind;
  readonly sequence: number;
  readonly capacity: number;
  readonly backend: LzipWorkerBackendType;
  readonly input: Uint8Array;
}

interface ReplyType {
  readonly sequence: number;
  readonly member?: Uint8Array<ArrayBuffer>;
  readonly status?: -10;
}

/** Verify the region shape before treating its first word as an atomic handoff. */
/** Read the state word that precedes the input. Transfer mode has no shared state word. */
function inputControl(input: Uint8Array): Int32Array | undefined {
  if (input.buffer instanceof ArrayBuffer && input.byteOffset === 0 && input.length === input.buffer.byteLength) {
    return;
  }
  if (
    typeof SharedArrayBuffer === "function" && input.buffer instanceof SharedArrayBuffer &&
    input.byteOffset === stateBytes && input.buffer.byteLength <= stateBytes + lzipMemberInputBytes
  ) {
    return new Int32Array(input.buffer, 0, 1);
  }
  throw new TypeError("Invalid Lzip Worker input storage.");
}

/** Require an owned complete member of the expected plaintext and wire sizes. */
function checkMember(
  member: Uint8Array<ArrayBuffer> | undefined,
  length: number,
  capacity: number,
): Uint8Array<ArrayBuffer> {
  if (!(member instanceof Uint8Array) || !(member.buffer instanceof ArrayBuffer)) {
    throw new TypeError("Invalid Lzip writer Worker result.");
  }
  checkLzipWritten(member.length, capacity);
  const trailer = new DataView(member.buffer, member.byteOffset + member.length - 20, 20);
  if (
    member[0] !== 76 || member[1] !== 90 || member[2] !== 73 || member[3] !== 80 || member[4] !== 1 ||
    trailer.getBigUint64(4, true) !== BigInt(length) || trailer.getBigUint64(12, true) !== BigInt(member.length)
  ) throw new TypeError("Invalid Lzip writer Worker member framing.");
  return member;
}

/**
 * Register one trusted dedicated Worker endpoint. A Wasm initializer runs
 * lazily on the first Wasm request and its return value belongs to this endpoint.
 */
export function serveLzipWriteWorker(
  scope: WorkerMessageScope,
  initialize?: () => LzipWorkerKernelType | Promise<LzipWorkerKernelType>,
): () => void {
  let backend: LzipWorkerBackendType | undefined;
  let kernel: LzipWorkerKernelType | undefined;
  let busy = false, stopped = false, sequence = 0;
  async function receive({ data }: MessageEvent<JobType>): Promise<void> {
    if (stopped || data?.kind !== kind) return;
    if (busy) {
      scope.postMessage({ sequence: data.sequence } satisfies ReplyType);
      return;
    }
    busy = true;
    let state: Int32Array | undefined;
    try {
      const { input, capacity } = data;
      if (
        data.sequence !== sequence || !(input instanceof Uint8Array) || input.length > lzipMemberInputBytes ||
        (data.backend !== "portable" && data.backend !== "wasm") ||
        (backend !== undefined && backend !== data.backend) ||
        !Number.isInteger(capacity) || capacity < lzipMinimumBytes ||
        capacity > lzipWriteCapacity(input.length, capacity)
      ) throw new TypeError("Invalid Lzip writer Worker request.");
      backend = data.backend;
      state = inputControl(input);
      if (state && Atomics.compareExchange(state, 0, published, running) !== published) {
        throw new TypeError("Lzip shared input was not published.");
      }
      let bytes: Uint8Array<ArrayBuffer>;
      if (backend === "wasm") {
        if (!kernel) {
          const loaded = await initialize?.();
          if (stopped) {
            loaded?.[Symbol.dispose]?.();
            return;
          }
          kernel = loaded;
        }
        if (!kernel?.writeLzipMember) throw new TypeError("Missing private Wasm Lzip writer.");
        bytes = kernel.writeLzipMember(input, capacity);
      } else {
        bytes = encodeLzipMember(input, capacity);
      }
      const member = checkMember(bytes, input.length, capacity);
      // Transfer only this member's extent, even if a supplied kernel used a larger buffer.
      const exact = member.length === member.buffer.byteLength ? member : member.slice();
      if (state) Atomics.store(state, 0, complete);
      sequence++;
      scope.postMessage({ sequence: data.sequence, member: exact } satisfies ReplyType, [exact.buffer]);
    } catch (reason) {
      if (stopped) return;
      if (reason instanceof FormatError && reason.code === "budget-exceeded") {
        if (state) Atomics.store(state, 0, complete);
        sequence++;
        scope.postMessage({ sequence: data.sequence, status: -10 } satisfies ReplyType);
      } else {
        scope.postMessage({ sequence: data.sequence } satisfies ReplyType);
      }
    } finally {
      busy = false;
    }
  }
  scope.addEventListener("message", receive);
  return () => {
    stopped = true;
    scope.removeEventListener("message", receive);
    const active = kernel;
    kernel = undefined;
    active?.[Symbol.dispose]?.();
  };
}

/**
 * Yield owned members in source order from up to four dedicated Workers. The
 * source stays borrowed. Abort the signal to interrupt a pending read or close
 * a paused iterator to retire the Workers.
 */
export function writeLzipWorkers(
  source: ByteSource,
  { backend = "portable", transport = "transfer", ...options }: LzipWriteWorkerOptionsType,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  if ((backend !== "portable" && backend !== "wasm") || (transport !== "transfer" && transport !== "shared")) {
    throw new TypeError("Invalid Lzip writer Worker options.");
  }
  if (transport === "shared" && (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false)) {
    throw new TypeError("Shared Lzip input requires SharedArrayBuffer and an isolated browser context.");
  }
  return writeOrderedLzip(
    source,
    options,
    ({ width, maxInput, create, timeout, signal }) =>
      Array.from({ length: width }, () => {
        let worker: DedicatedWorkerType | undefined;
        let shared: SharedArrayBuffer | undefined;
        let sequence = 0;
        return {
          step(plain, capacity) {
            signal.throwIfAborted();
            worker ??= create();
            signal.throwIfAborted();
            if (transport === "shared") shared ??= new SharedArrayBuffer(stateBytes + maxInput);
            const length = plain.length;
            const input = shared ? new Uint8Array(shared, stateBytes, length) : new Uint8Array(length);
            const state = inputControl(input);
            if (state && Atomics.load(state, 0) !== idle) throw new TypeError("The Lzip shared input is busy.");
            input.set(plain);
            if (state) Atomics.store(state, 0, published);
            const index = sequence++;
            const job = { kind, sequence: index, capacity, backend, input } satisfies JobType;
            return requestWorker(worker, job, "Lzip writer", signal, timeout, (reply: ReplyType) => {
              if (reply?.sequence !== index || (state && Atomics.load(state, 0) !== complete)) {
                throw new TypeError("Invalid Lzip writer Worker reply.");
              }
              if (reply.status !== undefined) checkLzipWriteStatus(reply.status);
              const member = checkMember(reply.member, length, capacity);
              if (state) Atomics.store(state, 0, idle);
              return { length: member.length, take: () => member };
            }, state ? [] : [input.buffer as ArrayBuffer]);
          },
          close() {
            const active = worker;
            worker = undefined;
            shared = undefined;
            return active?.terminate();
          },
        };
      }),
  );
}
