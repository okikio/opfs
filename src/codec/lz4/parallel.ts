/** Runs measured independent LZ4 blocks on dedicated Workers. The frame cursor stays with the stream. @module */
import { close } from "../../close.ts";
import { resolveKernels } from "../../native/mod.ts";
import type { Lz4Kernel, Native } from "../../native/types.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { decodeLz4, type Lz4BlockPoolType } from "./stream.ts";
import type { Lz4DecoderType, Lz4OptionsType } from "./types.ts";

const operation = "lz4-block";
const ceiling = 4 * 1024 * 1024;
type ScopeType = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage">;

export interface ParallelLz4OptionsType extends Omit<Lz4OptionsType, "frameBackend"> {
  /** Supply a fresh trusted dedicated Worker. The decoder takes ownership and terminates it. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Maximum number of admitted block slots. Defaults to two, with an implementation ceiling of four. */
  readonly workers?: number;
  /** Limit on one Worker reply, including startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

/** Both block transports use the same bounded read-ahead and reply deadlines. */
export function admitLz4Workers(workers: number, replyTimeoutMs: number): void {
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Parallel LZ4 requires one to four block slots.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid LZ4 block Worker reply timeout.");
  }
}

interface JobType {
  readonly kind: typeof operation;
  readonly sequence: number;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly length: number;
}

interface ReplyType {
  readonly sequence: number;
  readonly bytes?: Uint8Array<ArrayBuffer>;
}

/** Register before asynchronous native initialization so the first request stays with the Worker. */
export function serveLz4BlockWorker(
  scope: ScopeType,
  initialize?: () => Native | Promise<Native>,
): () => void {
  let kernel: Promise<Lz4Kernel> | undefined;
  const portable = resolveKernels().lz4;
  const empty = new Uint8Array();
  const receive = async ({ data }: MessageEvent<JobType>) => {
    if (data?.kind !== operation) return;
    try {
      if (
        !(data.bytes instanceof Uint8Array) || !(data.bytes.buffer instanceof ArrayBuffer) ||
        data.bytes.length > ceiling || !Number.isInteger(data.length) || data.length < 0 || data.length > ceiling
      ) throw new TypeError("Invalid LZ4 block job.");
      const backend = initialize
        ? await (kernel ??= Promise.resolve().then(initialize).then((native) => resolveKernels(native).lz4))
        : portable;
      const decoded = backend.decode(data.bytes, empty, data.length);
      const bytes = decoded.buffer instanceof ArrayBuffer &&
          decoded.byteOffset === 0 && decoded.byteLength === decoded.buffer.byteLength
        ? decoded as Uint8Array<ArrayBuffer>
        : new Uint8Array(decoded);
      scope.postMessage({ sequence: data.sequence, bytes } satisfies ReplyType, [bytes.buffer]);
    } catch {
      scope.postMessage({ sequence: data.sequence } satisfies ReplyType);
    }
  };
  scope.addEventListener("message", receive);
  return () => scope.removeEventListener("message", receive);
}

function openPool(createWorker: () => DedicatedWorkerType, capacity: number, timeout: number): Lz4BlockPoolType {
  const lifetime = new AbortController();
  const workers: (DedicatedWorkerType | undefined)[] = [];
  let sequence = 0;
  let retirement: Promise<void> | undefined;
  return {
    capacity,
    async decode(slot, bytes, length) {
      lifetime.signal.throwIfAborted();
      let worker = workers[slot];
      if (!worker) {
        const fresh = createWorker();
        if (workers.includes(fresh)) throw new TypeError("Each LZ4 block slot needs a distinct Worker.");
        workers[slot] = worker = fresh;
      }
      lifetime.signal.throwIfAborted();
      const index = sequence++;
      return await requestWorker(
        worker,
        {
          kind: operation,
          sequence: index,
          bytes,
          length,
        } satisfies JobType,
        "LZ4 block",
        lifetime.signal,
        timeout,
        (reply: ReplyType) => {
          if (
            reply?.sequence !== index || !(reply.bytes instanceof Uint8Array) ||
            !(reply.bytes.buffer instanceof ArrayBuffer) || reply.bytes.length !== length ||
            reply.bytes.byteOffset !== 0 || reply.bytes.buffer.byteLength !== length
          ) throw new TypeError("Invalid LZ4 block Worker reply.");
          return reply.bytes;
        },
        [bytes.buffer],
      );
    },
    close(reason) {
      lifetime.abort(reason);
      // Look up any Worker returned by a factory that synchronously aborted as it opened.
      return retirement ??= Promise.resolve().then(async () => {
        const actions = workers.flatMap((worker) => worker ? [() => worker.terminate()] : []);
        workers.length = 0;
        await close(actions);
      });
    },
  };
}

/**
 * Decode independent blocks concurrently and return output in frame order.
 * Linked frames use the local sequential parser. The decoder opens Workers only as compressed independent blocks arrive.
 */
export function createParallelLz4Decoder(
  source: ReadableStream<Uint8Array>,
  { createWorker, workers = 2, replyTimeoutMs = 30_000, ...options }: ParallelLz4OptionsType,
): Lz4DecoderType {
  admitLz4Workers(workers, replyTimeoutMs);
  return decodeLz4(source, options, undefined, openPool(createWorker, workers, replyTimeoutMs));
}
