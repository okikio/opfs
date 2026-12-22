/** Move BZh1 block preparation to a dedicated Worker while the encoder owns member framing. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { FormatError } from "../../format/error.ts";
import { bzipBlockRecordBytes, type BzipBlockWriterType, type CreateBzipBlockWriter } from "../../native/bzip.ts";
import type { createSharedBzipWriteSlots } from "../../native/shared/bzip-write.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { BzipBlocks, type BzipEncodedBlockType, bzipInputBlockBytes, bzipTransformCapacity } from "./encode.ts";

export type { WorkerMessageScope } from "../../worker/request.ts";

export type { CreateBzipBlockWriter } from "../../native/bzip.ts";

const kind = "bzip-prepare";
const controlBytes = Int32Array.BYTES_PER_ELEMENT;
const idle = 0;
const published = 1;
const running = 2;
const complete = 3;

/** Lifecycle and concurrency options for BZip2 encoder Workers. */
export interface BzipWritePoolOptionsType {
  /** Supply a fresh, trusted Worker running the handler for the selected backend. The encoder terminates it. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Maximum concurrent block Workers. Defaults to one, with a ceiling of four. */
  readonly workers?: number;
  /** Deadline for one block, including Worker startup. Default 30 seconds. */
  readonly replyTimeoutMs?: number;
}

/** A trusted Worker factory and the transport that matches its entrypoint. */
export type BzipWriteWorkerOptionsType =
  & BzipWritePoolOptionsType
  & (
    | {
      readonly backend?: "portable" | "wasm";
      /** Transfer an input copy, or reuse ordinary shared input. Results transfer in both modes. */
      readonly transport?: "transfer" | "shared";
    }
    | {
      readonly backend: "shared-wasm";
      readonly module: WebAssembly.Module;
      /** Places both input and output directly in imported shared linear memory. */
      readonly transport?: "shared";
    }
  );

interface JobType {
  readonly kind: typeof kind;
  readonly backend: "portable" | "wasm";
  readonly sequence: number;
  readonly input: Uint8Array;
  readonly maxBlockBytes: number;
  readonly maxSteps: number;
}

type ReplyType =
  | {
    readonly sequence: number;
    readonly backend: "portable" | "wasm";
    readonly steps: number;
    readonly block: BzipEncodedBlockType;
  }
  | { readonly sequence: number; readonly error: "budget-exceeded" | "worker" };

function natural(value: number, limit: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= limit;
}

/** Validate the span shape before obtaining an atomic view. Only the writer can publish input. */
function control(input: Uint8Array): Int32Array | undefined {
  if (input.buffer instanceof ArrayBuffer && input.byteOffset === 0 && input.byteLength === input.buffer.byteLength) {
    return undefined;
  }
  if (
    typeof SharedArrayBuffer === "function" && input.buffer instanceof SharedArrayBuffer &&
    input.byteOffset === controlBytes && input.length <= input.buffer.byteLength - controlBytes &&
    input.buffer.byteLength <= bzipInputBlockBytes + controlBytes
  ) return new Int32Array(input.buffer, 0, 1);
  throw new TypeError("Invalid BZip2 writer input storage.");
}

/** Register a block preparer on the encoder's exclusive message endpoint. */
export function serveBzipWriteWorker(
  scope: WorkerMessageScope,
  initialize?: () =>
    | { readonly createBzipBlockWriter?: CreateBzipBlockWriter }
    | Promise<{ readonly createBzipBlockWriter?: CreateBzipBlockWriter }>,
): () => void {
  let blocks: BzipBlocks | undefined;
  let native: BzipBlockWriterType | undefined;
  let stopped = false;
  let blockBytes = 0;
  let selectedBackend: JobType["backend"] | undefined;
  let pending = false;
  const receive = async ({ data }: MessageEvent<JobType>) => {
    if (stopped || data?.kind !== kind) return;
    if (pending) {
      scope.postMessage({ sequence: data.sequence, error: "worker" } satisfies ReplyType);
      return;
    }
    pending = true;
    try {
      const { sequence, input, maxBlockBytes, maxSteps, backend } = data;
      if (
        !(input instanceof Uint8Array) || !natural(maxBlockBytes, bzipInputBlockBytes) ||
        !input.length || input.length > maxBlockBytes || !natural(maxSteps, Number.MAX_SAFE_INTEGER) ||
        !natural(sequence, Number.MAX_SAFE_INTEGER) || (blockBytes !== 0 && blockBytes !== maxBlockBytes) ||
        (backend !== "portable" && backend !== "wasm") || (selectedBackend && backend !== selectedBackend)
      ) throw new TypeError("Invalid BZip2 writer request.");
      const state = control(input);
      if (state && Atomics.compareExchange(state, 0, published, running) !== published) {
        throw new TypeError("The shared BZip2 input was not published.");
      }
      blockBytes = maxBlockBytes;
      selectedBackend = backend;
      let steps = 0;
      let block: BzipEncodedBlockType;
      if (backend === "wasm") {
        if (!native) {
          const kernels = await initialize?.();
          if (stopped) return;
          if (!kernels?.createBzipBlockWriter) throw new TypeError("The Wasm BZip2 block preparer is unavailable.");
          native = kernels.createBzipBlockWriter(blockBytes);
        }
        ({ steps, block } = native.prepare(input, maxSteps));
      } else {
        blocks ??= new BzipBlocks(bzipTransformCapacity(blockBytes));
        const result = await blocks.prepare(input, {
          step(count) {
            if (count > maxSteps - steps) {
              throw new FormatError("budget-exceeded", "BZip2 encoder step limit exceeded.");
            }
            steps += count;
          },
          checkpoint() {},
        });
        block = { ...result, alphabet: result.alphabet.slice(), symbols: result.symbols.slice() };
      }
      if (stopped) return;
      if (state) Atomics.store(state, 0, complete);
      scope.postMessage(
        { sequence, backend, steps, block } satisfies ReplyType,
        [block.alphabet.buffer as ArrayBuffer, block.symbols.buffer as ArrayBuffer],
      );
    } catch (reason) {
      if (stopped) return;
      scope.postMessage(
        {
          sequence: data.sequence,
          error: reason instanceof FormatError && reason.code === "budget-exceeded" ? "budget-exceeded" : "worker",
        } satisfies ReplyType,
      );
    } finally {
      pending = false;
    }
  };
  scope.addEventListener("message", receive);
  return () => {
    stopped = true;
    scope.removeEventListener("message", receive);
    native?.[Symbol.dispose]();
    native = undefined;
  };
}

/** Reserve one source copy, one Worker workspace, and owned result spans. Reuse the slot only after a valid reply. */
export function openBzipWriteWorker(
  {
    createWorker,
    backend = "portable",
    transport = backend === "shared-wasm" ? "shared" : "transfer",
    replyTimeoutMs = 30_000,
  }: BzipWriteWorkerOptionsType,
  maxBlockBytes: number,
  shared?: ReturnType<typeof createSharedBzipWriteSlots>,
) {
  if (
    typeof createWorker !== "function" || (backend !== "portable" && backend !== "wasm" && backend !== "shared-wasm") ||
    (backend === "shared-wasm" && (!shared || transport !== "shared")) ||
    (transport !== "transfer" && transport !== "shared")
  ) {
    throw new TypeError("Invalid BZip2 writer Worker options.");
  }
  if (!natural(replyTimeoutMs, 0x7fff_ffff) || !replyTimeoutMs) throw new RangeError("Invalid BZip2 Worker timeout.");
  if (
    transport === "shared" &&
    (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false)
  ) throw new TypeError("Shared BZip2 input requires SharedArrayBuffer and an isolated browser context.");

  const capacity = bzipTransformCapacity(maxBlockBytes);
  let buffer: SharedArrayBuffer | undefined;
  let worker: DedicatedWorkerType | undefined;
  let slot: ReturnType<NonNullable<typeof shared>["allocate"]> | undefined;
  let sequence = 0;
  // The pool already charges one preparation workspace and owned result per lane.
  // Private Wasm also holds a transient input and packed record in linear memory.
  const wasmBytes = backend === "wasm" ? maxBlockBytes + bzipBlockRecordBytes(maxBlockBytes) : 0;
  const resultBytes = 256 + 2 * (capacity + 1);
  return {
    memoryBytes: maxBlockBytes
      ? resultBytes +
        (shared
          ? shared.slotBytes(maxBlockBytes)
          : maxBlockBytes + wasmBytes + (transport === "shared" ? controlBytes : 0))
      : 0,
    async prepare(plain: Uint8Array, maxSteps: number, signal: AbortSignal) {
      signal.throwIfAborted();
      worker ??= createWorker();
      const index = sequence++;
      if (backend === "shared-wasm") {
        slot ??= shared!.allocate(maxBlockBytes);
        return await slot.prepare(worker, index, plain, maxSteps, signal, replyTimeoutMs);
      }
      if (transport === "shared") buffer ??= new SharedArrayBuffer(maxBlockBytes + controlBytes);
      const input = buffer ? new Uint8Array(buffer, controlBytes, plain.length) : new Uint8Array(plain.length);
      const state = control(input);
      if (state && Atomics.load(state, 0) !== idle) throw new TypeError("The BZip2 Worker input is busy.");
      input.set(plain);
      if (state) Atomics.store(state, 0, published);
      const job = { kind, backend, sequence: index, input, maxBlockBytes, maxSteps } satisfies JobType;
      return await requestWorker(worker, job, "BZip2 writer", signal, replyTimeoutMs, (reply: ReplyType) => {
        if (reply?.sequence !== index) throw new TypeError("Invalid BZip2 writer Worker sequence.");
        if ("error" in reply) {
          if (reply.error === "budget-exceeded") {
            throw new FormatError("budget-exceeded", "BZip2 encoder step limit exceeded.");
          }
          throw new TypeError("The BZip2 writer Worker refused its request.");
        }
        if (reply.backend !== backend) throw new TypeError("Invalid BZip2 writer Worker backend.");
        const { block, steps } = reply;
        const transformed = bzipTransformCapacity(plain.length);
        if (
          !natural(steps, maxSteps) || !block || !natural(block.origin, transformed - 1) ||
          !natural(block.checksum, 0xffff_ffff) || !(block.alphabet instanceof Uint8Array) ||
          block.alphabet.length === 0 || block.alphabet.length > 256 ||
          block.alphabet.byteLength !== block.alphabet.buffer.byteLength ||
          block.alphabet.some((value, index, values) => index > 0 && value <= values[index - 1]!) ||
          !(block.symbols instanceof Uint16Array) || block.symbols.byteLength !== block.symbols.buffer.byteLength ||
          block.symbols.length === 0 || block.symbols.length > transformed + 1 ||
          block.symbols[block.symbols.length - 1] !== block.alphabet.length + 1 ||
          block.symbols.some((value, index, values) => index + 1 < values.length && value > block.alphabet.length) ||
          (state && Atomics.load(state, 0) !== complete)
        ) throw new TypeError("Invalid BZip2 writer Worker receipt.");
        if (state) Atomics.store(state, 0, idle);
        return { block, steps };
      }, state ? [] : [input.buffer as ArrayBuffer]);
    },
    async close(): Promise<void> {
      const owned = worker;
      worker = undefined;
      buffer = undefined;
      slot = undefined;
      await owned?.terminate();
    },
  };
}
