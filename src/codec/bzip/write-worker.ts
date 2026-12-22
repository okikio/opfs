/** Move BZh1 block preparation to a dedicated Worker while the encoder owns member framing. @module */
import { FormatError } from "../../format/error.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { BzipBlocks, type BzipEncodedBlockType, bzipInputBlockBytes, bzipTransformCapacity } from "./encode.ts";

const kind = "bzip-prepare";
const controlBytes = Int32Array.BYTES_PER_ELEMENT;
const idle = 0;
const published = 1;
const running = 2;
const complete = 3;

type ScopeType = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage">;

export interface BzipWriteWorkerOptionsType {
  /** Supply a fresh, trusted dedicated Worker running serveBzipWriteWorker. The writer terminates it. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Maximum concurrent block Workers. Defaults to one, with a ceiling of four. */
  readonly workers?: number;
  /** Transfer an owned input copy, or reuse one shared input span. Replies transfer their symbols in both modes. */
  readonly transport?: "transfer" | "shared";
  /** Deadline for one block, including Worker startup. Default 30 seconds. */
  readonly replyTimeoutMs?: number;
}

interface JobType {
  readonly kind: typeof kind;
  readonly sequence: number;
  readonly input: Uint8Array;
  readonly maxBlockBytes: number;
  readonly maxSteps: number;
}

type ReplyType =
  | { readonly sequence: number; readonly steps: number; readonly block: BzipEncodedBlockType }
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

/** Register the portable block preparer. The message endpoint must belong exclusively to this encoder. */
export function serveBzipWriteWorker(scope: ScopeType): () => void {
  let blocks: BzipBlocks | undefined;
  let blockBytes = 0;
  let pending = false;
  const receive = async ({ data }: MessageEvent<JobType>) => {
    if (data?.kind !== kind) return;
    if (pending) {
      scope.postMessage({ sequence: data.sequence, error: "worker" } satisfies ReplyType);
      return;
    }
    pending = true;
    try {
      const { sequence, input, maxBlockBytes, maxSteps } = data;
      if (
        !(input instanceof Uint8Array) || !natural(maxBlockBytes, bzipInputBlockBytes) ||
        !input.length || input.length > maxBlockBytes || !natural(maxSteps, Number.MAX_SAFE_INTEGER) ||
        !natural(sequence, Number.MAX_SAFE_INTEGER) || (blocks && blockBytes !== maxBlockBytes)
      ) throw new TypeError("Invalid BZip2 writer request.");
      const state = control(input);
      if (state && Atomics.compareExchange(state, 0, published, running) !== published) {
        throw new TypeError("The shared BZip2 input was not published.");
      }
      blockBytes = maxBlockBytes;
      blocks ??= new BzipBlocks(bzipTransformCapacity(blockBytes));
      let steps = 0;
      const result = await blocks.prepare(input, {
        step(count) {
          if (count > maxSteps - steps) throw new FormatError("budget-exceeded", "BZip2 encoder step limit exceeded.");
          steps += count;
        },
        checkpoint() {},
      });
      const alphabet = result.alphabet.slice();
      const symbols = result.symbols.slice();
      if (state) Atomics.store(state, 0, complete);
      scope.postMessage(
        { sequence, steps, block: { ...result, alphabet, symbols } } satisfies ReplyType,
        [alphabet.buffer, symbols.buffer],
      );
    } catch (reason) {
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
  return () => scope.removeEventListener("message", receive);
}

/** Reserve one source copy, one Worker workspace, and owned result spans. Reuse the slot only after a valid reply. */
export function openBzipWriteWorker(
  { createWorker, transport = "transfer", replyTimeoutMs = 30_000 }: BzipWriteWorkerOptionsType,
  maxBlockBytes: number,
) {
  if (typeof createWorker !== "function" || (transport !== "transfer" && transport !== "shared")) {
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
  let sequence = 0;
  return {
    memoryBytes: maxBlockBytes
      ? maxBlockBytes + 256 + 2 * (capacity + 1) + (transport === "shared" ? controlBytes : 0)
      : 0,
    async prepare(plain: Uint8Array, maxSteps: number, signal: AbortSignal) {
      signal.throwIfAborted();
      worker ??= createWorker();
      if (transport === "shared") buffer ??= new SharedArrayBuffer(maxBlockBytes + controlBytes);
      const input = buffer ? new Uint8Array(buffer, controlBytes, plain.length) : new Uint8Array(plain.length);
      const state = control(input);
      if (state && Atomics.load(state, 0) !== idle) throw new TypeError("The BZip2 Worker input is busy.");
      input.set(plain);
      if (state) Atomics.store(state, 0, published);
      const index = sequence++;
      const job = { kind, sequence: index, input, maxBlockBytes, maxSteps } satisfies JobType;
      return await requestWorker(worker, job, "BZip2 writer", signal, replyTimeoutMs, (reply: ReplyType) => {
        if (reply?.sequence !== index) throw new TypeError("Invalid BZip2 writer Worker sequence.");
        if ("error" in reply) {
          if (reply.error === "budget-exceeded") {
            throw new FormatError("budget-exceeded", "BZip2 encoder step limit exceeded.");
          }
          throw new TypeError("The BZip2 writer Worker refused its request.");
        }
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
      await owned?.terminate();
    },
  };
}
