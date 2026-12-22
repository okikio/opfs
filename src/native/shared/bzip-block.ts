/** In-place verification of independent BZip2 tables in imported shared Wasm memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { bzipKernelError, type BzipVerificationType, readBzipVerification } from "../bzip.ts";
import { BZIP_STATUS_BASE } from "../types.ts";
import { createSharedArena, openSharedLane, sharedBuffer, type SharedLaneType } from "./arena.ts";

export type { WorkerMessageScope } from "../../worker/request.ts";

const operation = "opfs_bzip_verify_block";
const kind = "bzip-shared-wasm-verify";
const word = Uint32Array.BYTES_PER_ELEMENT;
const frequenciesBytes = 256 * word;
const receiptBytes = 3 * word;
const idle = 0;
const published = 1;
const running = 2;
const complete = 3;

type Verify = (
  table: number,
  position: number,
  origin: number,
  frequencies: number,
  maxSteps: number,
  maxDecoded: number,
  receipt: number,
) => number;

interface BlockLaneType extends SharedLaneType {
  readonly offset: number;
  readonly capacity: number;
}

interface RequestType {
  readonly kind: typeof kind;
  readonly sequence: number;
  readonly lane?: BlockLaneType;
  readonly position: number;
  readonly origin: number;
  readonly maxSteps: number;
  readonly maxDecoded: number;
}

interface ReplyType {
  readonly sequence: number;
  readonly code: number;
}

function integer(value: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

/** Derive offsets on both sides so neither can vary the spans after the lane opens. */
function layout({ offset, capacity }: BlockLaneType) {
  const table = offset + word;
  const frequencies = table + capacity * word;
  const receipt = frequencies + frequenciesBytes;
  return { table, frequencies, receipt, end: receipt + receiptBytes };
}

function open(lane: BlockLaneType) {
  const memory = sharedBuffer(lane.memory);
  if (
    !integer(lane.offset, memory.byteLength) || lane.offset % word ||
    !integer(lane.capacity, 900000) || !lane.capacity || layout(lane).end > memory.byteLength
  ) {
    throw new TypeError("Invalid shared Wasm BZip2 block lane.");
  }
  const verify = openSharedLane(lane, operation)[operation] as Verify;
  const { table, frequencies, receipt } = layout(lane);
  return { lane, verify, table, frequencies, receipt };
}

/** Serve one independently owned lane on a trusted dedicated Worker. */
export function serveSharedBzipBlockWorker(scope: WorkerMessageScope): () => void {
  let active: ReturnType<typeof open> | undefined;
  const receive = ({ data }: MessageEvent<RequestType>) => {
    if (data?.kind !== kind) return;
    let code = -2;
    try {
      if (data.lane) {
        if (active) throw new TypeError("The BZip2 block Worker already owns a lane.");
        active = open(data.lane);
      }
      if (!active) throw new TypeError("The BZip2 block Worker has no lane.");
      const { lane, verify, table, frequencies, receipt } = active;
      const memory = sharedBuffer(lane.memory);
      const state = new Int32Array(memory, lane.offset, 1);
      const { position, origin, maxSteps, maxDecoded } = data;
      if (
        !integer(position, lane.capacity) || !position || !integer(origin, position - 1) ||
        !integer(maxSteps, 1024 * 1024 * 1024) || !integer(maxDecoded, Number.MAX_SAFE_INTEGER) ||
        Atomics.compareExchange(state, 0, published, running) !== published
      ) {
        throw new TypeError("Invalid shared Wasm BZip2 block request.");
      }
      code = verify(table, position, origin, frequencies, maxSteps, Math.min(maxDecoded, 52 * position), receipt);
      Atomics.store(state, 0, complete);
    } catch {
      // Leave a trapped or malformed slot unavailable. The decoder retires the arena after refusal.
    }
    scope.postMessage({ sequence: data.sequence, code } satisfies ReplyType);
  };
  scope.addEventListener("message", receive);
  return () => {
    scope.removeEventListener("message", receive);
    active = undefined;
  };
}

/** Prepare one shared arena per decoder and allocate one nonoverlapping region per active slot. */
export function createSharedBzipBlocks(module: WebAssembly.Module) {
  let arena: ReturnType<typeof createSharedArena> | undefined;
  const own = () => arena ??= createSharedArena(module, operation);
  const regionBytes = (capacity: number) => word + capacity * word + frequenciesBytes + receiptBytes;

  return {
    slotBytes: (capacity: number) => own().laneBytes + regionBytes(capacity) + word - 1,
    allocate(capacity: number) {
      const owner = own();
      const offset = owner.allocate(regionBytes(capacity), word);
      const lane = { ...owner.lane(), offset, capacity };
      const { table, frequencies, receipt } = layout(lane);
      const bytes = new Uint32Array(sharedBuffer(lane.memory), table, capacity);
      let offered = false;
      return {
        table: bytes,
        verify(
          worker: DedicatedWorkerType,
          sequence: number,
          position: number,
          origin: number,
          counts: Uint32Array,
          maxSteps: number,
          maxDecoded: number,
          signal: AbortSignal,
          timeout: number,
        ): Promise<BzipVerificationType & { table: Uint32Array }> {
          const memory = sharedBuffer(lane.memory);
          const state = new Int32Array(memory, lane.offset, 1);
          if (Atomics.load(state, 0) !== idle) throw new TypeError("The shared Wasm BZip2 slot is still in use.");
          new Uint32Array(memory, frequencies, 256).set(counts);
          Atomics.store(state, 0, published);
          const job = {
            kind,
            sequence,
            position,
            origin,
            maxSteps,
            maxDecoded,
            ...(!offered ? { lane } : {}),
          } satisfies RequestType;
          offered = true;
          return requestWorker(worker, job, "shared Wasm BZip2 verification", signal, timeout, (reply: ReplyType) => {
            if (reply?.sequence !== sequence || Atomics.load(state, 0) !== complete) {
              throw new TypeError("The shared Wasm BZip2 slot did not return a receipt.");
            }
            if (reply.code < BZIP_STATUS_BASE) throw bzipKernelError(reply.code);
            if (reply.code !== 0) throw new TypeError("Shared Wasm refused the BZip2 verification spans.");
            const result = readBzipVerification(
              new DataView(sharedBuffer(lane.memory), receipt, receiptBytes),
              position,
              maxSteps,
              maxDecoded,
            );
            Atomics.store(state, 0, idle);
            return { ...result, table: bytes };
          });
        },
      };
    },
    close() {
      arena = undefined;
    },
  };
}
