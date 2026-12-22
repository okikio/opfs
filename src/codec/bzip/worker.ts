/** Private protocol for a dedicated BZip2 block verification Worker. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { close } from "../../close.ts";
import type { BzipVerificationType, VerifyBzipBlock } from "../../native/bzip.ts";
import { createSharedBzipBlocks } from "../../native/shared/bzip-block.ts";
import { FormatError } from "../../format/error.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { verifyBzipBlock } from "./block.ts";

export type { WorkerMessageScope } from "../../worker/request.ts";

export type { VerifyBzipBlock } from "../../native/bzip.ts";

const operation = "bzip-verify";
const wasmOperation = "bzip-wasm-verify";
const controlBytes = Int32Array.BYTES_PER_ELEMENT;
const idle = 0;
const published = 1;
const running = 2;
const complete = 3;

/** Lifecycle and concurrency options for BZip2 verification Workers. */
export interface BzipReadWorkerOptionsType {
  /** Supply a fresh, trusted dedicated Worker. The decoder terminates it. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Maximum verification Workers. Defaults to one, with a ceiling of four. */
  readonly workers?: number;
  /** Deadline for each verification reply including startup. Default 30 seconds. */
  readonly replyTimeoutMs?: number;
}

/** Select the verification backend and its matching trusted Worker endpoint. */
export type BzipWorkerOptionsType =
  & BzipReadWorkerOptionsType
  & (
    | {
      /** Select TypeScript or a Worker initialized with private Wasm. */
      readonly backend?: "portable" | "wasm";
      /** Move the transformed table by default, or reuse one ordinary shared buffer. */
      readonly transport?: "transfer" | "shared";
    }
    | {
      /** Use one imported linear memory with disjoint regions for all Workers. */
      readonly backend: "shared-wasm";
      readonly module: WebAssembly.Module;
      readonly transport?: "shared";
    }
  );

interface RequestType {
  readonly kind: typeof operation | typeof wasmOperation;
  readonly sequence: number;
  readonly table: Uint32Array;
  readonly frequencies: Uint32Array;
  readonly position: number;
  readonly origin: number;
  readonly maxSteps: number;
  readonly maxDecoded: number;
}

export type { BzipVerificationType } from "../../native/bzip.ts";

type ReplyType =
  | {
    readonly sequence: number;
    readonly result: BzipVerificationType;
    readonly wasm?: true;
    readonly table?: Uint32Array;
  }
  | { readonly sequence: number; readonly error: { readonly code: string; readonly message: string } };

function natural(value: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

/** The first word synchronizes access to a shared transformed table. Transferred tables have no control word. */
function control(table: Uint32Array): Int32Array | undefined {
  if (table.buffer instanceof ArrayBuffer && table.byteOffset === 0 && table.byteLength === table.buffer.byteLength) {
    return undefined;
  }
  if (
    typeof SharedArrayBuffer === "function" && table.buffer instanceof SharedArrayBuffer &&
    table.byteOffset === controlBytes && table.byteOffset + table.byteLength === table.buffer.byteLength
  ) return new Int32Array(table.buffer, 0, 1);
  throw new TypeError("Invalid BZip2 Worker table storage.");
}

/** Register the verifier on a trusted dedicated Worker before the first request arrives. */
export function serveBzipBlockWorker(
  scope: WorkerMessageScope,
  initialize?: () =>
    | { readonly verifyBzipBlock?: VerifyBzipBlock }
    | Promise<{ readonly verifyBzipBlock?: VerifyBzipBlock }>,
): () => void {
  let kernel: Promise<VerifyBzipBlock> | undefined;
  const open = () =>
    kernel ??= Promise.resolve().then(initialize).then((native) => {
      if (!native?.verifyBzipBlock) throw new TypeError("The BZip2 Worker needs a Wasm block verification export.");
      return native.verifyBzipBlock;
    });
  const receive = async ({ data }: MessageEvent<RequestType>) => {
    if (data?.kind !== operation && data?.kind !== wasmOperation) return;
    try {
      const { table, frequencies, position, origin, maxSteps, maxDecoded, sequence } = data;
      if (
        !(table instanceof Uint32Array) || table.length > 900000 || !natural(position, table.length) ||
        position === 0 ||
        !natural(origin, position - 1) || !(frequencies instanceof Uint32Array) || frequencies.length !== 256 ||
        !natural(maxSteps, 1024 * 1024 * 1024) || !natural(maxDecoded, Number.MAX_SAFE_INTEGER) ||
        !natural(sequence, Number.MAX_SAFE_INTEGER)
      ) throw new TypeError("Invalid BZip2 verification request.");
      const state = control(table);
      if (state && Atomics.compareExchange(state, 0, published, running) !== published) {
        throw new TypeError("The shared BZip2 table was not published.");
      }
      if (frequencies.reduce((count, next) => count + next, 0) !== position) {
        throw new TypeError("Invalid BZip2 frequency count.");
      }
      const wasm = data.kind === wasmOperation;
      const result = wasm
        ? (await open())(table, position, origin, frequencies, maxSteps, maxDecoded)
        : await verifyPortable(table, position, origin, frequencies, maxSteps, maxDecoded);
      const reply = { sequence, result, ...(wasm ? { wasm: true as const } : {}) };
      if (state) {
        Atomics.store(state, 0, complete);
        scope.postMessage(reply satisfies ReplyType);
      } else {
        scope.postMessage({ ...reply, table } satisfies ReplyType, [table.buffer as ArrayBuffer]);
      }
    } catch (error) {
      scope.postMessage(
        {
          sequence: data.sequence,
          error: error instanceof FormatError
            ? { code: error.code, message: error.message }
            : { code: "worker", message: "Invalid BZip2 verification Worker request." },
        } satisfies ReplyType,
      );
    }
  };
  scope.addEventListener("message", receive);
  return () => scope.removeEventListener("message", receive);
}

async function verifyPortable(
  table: Uint32Array,
  position: number,
  origin: number,
  frequencies: Uint32Array,
  maxSteps: number,
  maxDecoded: number,
): Promise<BzipVerificationType> {
  let steps = 0;
  let decoded = 0;
  const verified = await verifyBzipBlock(table, position, origin, frequencies, {
    step(count) {
      if (count > maxSteps - steps) throw new FormatError("budget-exceeded", "BZip2 CPU step limit exceeded.");
      steps += count;
    },
    decoded(count) {
      if (count > maxDecoded - decoded) throw new FormatError("budget-exceeded", "Decoded byte limit exceeded.");
      decoded += count;
    },
    due: () => false,
    pause: () => Promise.resolve(),
  });
  return { ...verified, steps };
}

/** Own one in-flight request and reuse its transformed table after the reply is accepted. */
function openBzipVerifier(
  { createWorker, transport = "transfer", backend = "portable", replyTimeoutMs = 30_000 }: BzipWorkerOptionsType,
  shared?: ReturnType<typeof createSharedBzipBlocks>,
) {
  if (typeof createWorker !== "function" || (transport !== "transfer" && transport !== "shared")) {
    throw new TypeError("Invalid BZip2 Worker options.");
  }
  if (backend !== "portable" && backend !== "wasm" && (!shared || backend !== "shared-wasm")) {
    throw new TypeError("Invalid BZip2 verification backend.");
  }
  if (!natural(replyTimeoutMs, 0x7fff_ffff) || replyTimeoutMs === 0) {
    throw new RangeError("Invalid BZip2 Worker reply timeout.");
  }
  if (
    transport === "shared" &&
    (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false)
  ) throw new TypeError("Shared BZip2 blocks require SharedArrayBuffer and an isolated browser context.");
  let worker: DedicatedWorkerType | undefined;
  let sharedSlot: ReturnType<ReturnType<typeof createSharedBzipBlocks>["allocate"]> | undefined;
  let sequence = 0;
  let retirement: Promise<void> | undefined;
  return {
    slotBytes(size: number): number {
      if (shared) return shared.slotBytes(size);
      const control = transport === "shared" ? controlBytes : 0;
      return 4 * size + control + (backend === "wasm" ? 4 * size + 1024 + 12 : 0);
    },
    allocate(size: number): Uint32Array {
      if (shared) return (sharedSlot = shared.allocate(size)).table;
      return transport === "shared"
        ? new Uint32Array(new SharedArrayBuffer(controlBytes + 4 * size), controlBytes, size)
        : new Uint32Array(size);
    },
    verify(
      table: Uint32Array,
      position: number,
      origin: number,
      frequencies: Uint32Array,
      maxSteps: number,
      maxDecoded: number,
      signal: AbortSignal,
    ): Promise<BzipVerificationType & { table: Uint32Array }> {
      signal.throwIfAborted();
      worker ??= createWorker();
      const index = sequence++;
      if (sharedSlot) {
        if (sharedSlot.table !== table) throw new TypeError("The BZip2 table belongs to a different shared Wasm slot.");
        return sharedSlot.verify(
          worker,
          index,
          position,
          origin,
          frequencies,
          maxSteps,
          maxDecoded,
          signal,
          replyTimeoutMs,
        );
      }
      const size = table.length;
      const state = control(table);
      if (state && Atomics.compareExchange(state, 0, idle, published) !== idle) {
        throw new TypeError("The shared BZip2 table is still in use.");
      }
      const job = {
        kind: backend === "wasm" ? wasmOperation : operation,
        sequence: index,
        table,
        position,
        origin,
        frequencies,
        maxSteps,
        maxDecoded,
      } as const;
      return requestWorker(worker, job, "BZip2 verification", signal, replyTimeoutMs, (reply: ReplyType) => {
        if (reply?.sequence !== index) throw new TypeError("Invalid BZip2 verification Worker sequence.");
        if ("error" in reply) {
          const { code, message } = reply.error;
          if ((code === "invalid-archive" || code === "budget-exceeded") && typeof message === "string") {
            throw new FormatError(code, message);
          }
          throw new TypeError("The BZip2 verification Worker refused its request.");
        }
        const { result } = reply;
        if ((reply.wasm === true) !== (backend === "wasm")) {
          throw new TypeError("Invalid BZip2 verification Worker backend.");
        }
        if (
          !result || !natural(result.checksum, 0xffff_ffff) ||
          !natural(result.expanded, Math.min(52 * position, maxDecoded)) ||
          !natural(result.steps, maxSteps) || result.steps !== 2 * position + result.expanded
        ) throw new TypeError("Invalid BZip2 verification Worker receipt.");
        if (state) {
          if (reply.table !== undefined || Atomics.load(state, 0) !== complete) {
            throw new TypeError("The shared BZip2 table was not returned.");
          }
          Atomics.store(state, 0, idle);
          return { ...result, table };
        }
        const returned = reply.table;
        if (!(returned instanceof Uint32Array) || returned.length !== size || control(returned) !== undefined) {
          throw new TypeError("Invalid BZip2 verification Worker table.");
        }
        return { ...result, table: returned };
      }, state ? [] : [table.buffer as ArrayBuffer]);
    },
    close(): Promise<void> {
      return retirement ??= Promise.resolve().then(async () => {
        const owned = worker;
        worker = undefined;
        sharedSlot = undefined;
        await owned?.terminate();
      });
    },
  };
}

/** Open bounded slots lazily. A returned table belongs to its replay until that replay ends. */
export function openBzipPool(options: BzipWorkerOptionsType) {
  if (typeof options.createWorker !== "function") throw new TypeError("BZip2 requires a Worker factory.");
  const capacity = options.workers ?? 1;
  if (!natural(capacity, 4) || capacity === 0) throw new RangeError("BZip2 requires one to four Worker slots.");
  if (options.backend === "shared-wasm" && options.transport !== undefined && options.transport !== "shared") {
    throw new TypeError("Imported Wasm BZip2 blocks require shared transport.");
  }
  const shared = options.backend === "shared-wasm" ? createSharedBzipBlocks(options.module) : undefined;
  const endpoints = new Set<DedicatedWorkerType>();
  const init = () =>
    openBzipVerifier({
      ...options,
      createWorker() {
        const worker = options.createWorker();
        if (endpoints.has(worker)) throw new TypeError("Each BZip2 block slot requires a fresh Worker.");
        endpoints.add(worker);
        return worker;
      },
    }, shared);
  // Validate the options without acquiring an endpoint.
  const first = { verifier: init() };
  const slots: BzipWorkerSlotType[] = [first];
  const idle: BzipWorkerSlotType[] = [first];
  return {
    capacity,
    slotBytes: first.verifier.slotBytes,
    acquire(): BzipWorkerSlotType {
      const spare = idle.pop();
      if (spare) return spare;
      if (slots.length === capacity) throw new TypeError("The BZip2 Worker slots are occupied.");
      const slot = { verifier: init() };
      slots.push(slot);
      return slot;
    },
    release(slot: BzipWorkerSlotType, table?: Uint32Array) {
      if (table) slot.table = table;
      else delete slot.table;
      idle.push(slot);
    },
    async close() {
      const results = await Promise.allSettled(slots.map(({ verifier }) => verifier.close()));
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      idle.length = slots.length = 0;
      endpoints.clear();
      shared?.close();
      await close([], errors);
    },
  };
}

export interface BzipWorkerSlotType {
  readonly verifier: ReturnType<typeof openBzipVerifier>;
  table?: Uint32Array;
}
