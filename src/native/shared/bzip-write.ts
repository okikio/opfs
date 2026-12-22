/** Independent BZh1 block preparation in one imported shared Wasm memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { bzipInputBlockBytes } from "../../codec/bzip/encode.ts";
import { FormatError } from "../../format/error.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { bzipBlockRecordBytes, readBzipPreparedBlock } from "../bzip.ts";
import { createSharedArena, openSharedLane, sharedBuffer, type SharedLaneType } from "./arena.ts";

export type { WorkerMessageScope } from "../../worker/request.ts";

const operation = "opfs_bzip_prepare_block";
const kind = "bzip-shared-wasm-prepare";
const word = Int32Array.BYTES_PER_ELEMENT;
const idle = 0;
const published = 1;
const running = 2;
const complete = 3;

type Prepare = (
  handle: number,
  input: number,
  length: number,
  output: number,
  capacity: number,
  steps: bigint,
) => number;

interface WriteLaneType extends SharedLaneType {
  readonly offset: number;
  readonly maximum: number;
}

interface RequestType {
  readonly kind: typeof kind;
  readonly sequence: number;
  readonly lane?: WriteLaneType;
  readonly length: number;
  readonly maxSteps: number;
}

interface ReplyType {
  readonly sequence: number;
  readonly code: number;
}

function integer(value: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

/** Derive disjoint input and packed output from the original, immutable lane description. */
function layout({ offset, maximum }: Pick<WriteLaneType, "offset" | "maximum">) {
  const input = offset + word;
  const output = input + maximum;
  const outputBytes = bzipBlockRecordBytes(maximum);
  return { input, output, outputBytes, end: output + outputBytes };
}

function open(lane: WriteLaneType) {
  const memory = sharedBuffer(lane.memory);
  if (
    !integer(lane.offset, memory.byteLength) || lane.offset % word ||
    !integer(lane.maximum, bzipInputBlockBytes) || !lane.maximum || layout(lane).end > memory.byteLength
  ) throw new TypeError("Invalid shared Wasm BZip2 writer lane.");
  const exports = openSharedLane(lane, operation);
  const openSlot = exports.opfs_bzip_prepare_open;
  const close = exports.opfs_close;
  if (typeof openSlot !== "function" || typeof close !== "function") {
    throw new TypeError("Shared Wasm has no BZip2 writer slot.");
  }
  const handle = (openSlot(lane.maximum) as number) >>> 0;
  if (!handle) throw new FormatError("budget-exceeded", "Shared Wasm could not allocate BZip2 preparation workspace.");
  const prepare = exports[operation] as Prepare;
  return { lane, handle, prepare, close };
}

/** Serve one Worker lane. Its stack, TLS, and Rust state belong exclusively to this endpoint. */
export function serveSharedBzipWriteWorker(scope: WorkerMessageScope): () => void {
  let active: ReturnType<typeof open> | undefined;
  const receive = ({ data }: MessageEvent<RequestType>) => {
    if (data?.kind !== kind) return;
    let code = -2;
    try {
      if (data.lane) {
        if (active) throw new TypeError("The shared Wasm BZip2 writer already owns a lane.");
        active = open(data.lane);
      }
      if (!active) throw new TypeError("The shared Wasm BZip2 writer has no lane.");
      const { lane, handle, prepare } = active;
      const { length, maxSteps } = data;
      const state = new Int32Array(sharedBuffer(lane.memory), lane.offset, 1);
      if (
        !integer(length, lane.maximum) || !length || !integer(maxSteps, Number.MAX_SAFE_INTEGER) ||
        Atomics.compareExchange(state, 0, published, running) !== published
      ) throw new TypeError("Invalid shared Wasm BZip2 writer request.");
      const { input, output, outputBytes } = layout(lane);
      code = prepare(handle, input, length, output, outputBytes, BigInt(maxSteps));
      Atomics.store(state, 0, complete);
    } catch (reason) {
      if (reason instanceof FormatError && reason.code === "budget-exceeded") code = -10;
      // A trapped or malformed lane stays unavailable. The encoder retires its arena on failure.
    }
    scope.postMessage({ sequence: data.sequence, code } satisfies ReplyType);
  };
  scope.addEventListener("message", receive);
  return () => {
    scope.removeEventListener("message", receive);
    active?.close(active.handle);
    active = undefined;
  };
}

/** Share one linear memory across the pool and give each active slot its own input, output, stack, and TLS. */
export function createSharedBzipWriteSlots(module: WebAssembly.Module) {
  let arena: ReturnType<typeof createSharedArena> | undefined;
  const own = () => arena ??= createSharedArena(module, operation);
  const regionBytes = (maximum: number) => word + maximum + bzipBlockRecordBytes(maximum);
  return {
    slotBytes: (maximum: number) => own().laneBytes + regionBytes(maximum) + word - 1,
    allocate(maximum: number) {
      const owner = own();
      const offset = owner.allocate(regionBytes(maximum), word);
      const lane = { ...owner.lane(), offset, maximum };
      const { input, output, outputBytes } = layout(lane);
      let offered = false;
      return {
        prepare(
          worker: DedicatedWorkerType,
          sequence: number,
          plain: Uint8Array,
          maxSteps: number,
          signal: AbortSignal,
          timeout: number,
        ) {
          signal.throwIfAborted();
          const length = plain.length;
          if (!length || length > maximum || !integer(maxSteps, Number.MAX_SAFE_INTEGER)) {
            throw new RangeError("Invalid shared Wasm BZip2 preparation extent or work grant.");
          }
          const memory = sharedBuffer(lane.memory);
          const state = new Int32Array(memory, offset, 1);
          if (Atomics.load(state, 0) !== idle) throw new TypeError("The shared Wasm BZip2 writer is busy.");
          new Uint8Array(memory, input, length).set(plain);
          Atomics.store(state, 0, published);
          const job = { kind, sequence, length, maxSteps, ...(offered ? {} : { lane }) } satisfies RequestType;
          offered = true;
          return requestWorker(worker, job, "shared Wasm BZip2 writer", signal, timeout, (reply: ReplyType) => {
            if (reply?.sequence !== sequence) throw new TypeError("Invalid shared Wasm BZip2 writer sequence.");
            if (reply.code === -10) {
              throw new FormatError("budget-exceeded", "Shared Wasm exceeded its BZip2 writer grant.");
            }
            if (!integer(reply.code, outputBytes) || !reply.code || Atomics.load(state, 0) !== complete) {
              throw new TypeError("Shared Wasm refused the BZip2 preparation spans.");
            }
            // The Worker has stopped writing. Copy the verified record before reusing the slot.
            const result = readBzipPreparedBlock(
              new Uint8Array(sharedBuffer(lane.memory), output, reply.code),
              length,
              maxSteps,
            );
            Atomics.store(state, 0, idle);
            return result;
          });
        },
      };
    },
    close() {
      arena = undefined;
    },
  };
}
