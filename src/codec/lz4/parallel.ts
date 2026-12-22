/** Runs measured independent LZ4 blocks on dedicated Workers. The frame cursor stays with the stream. @module */
import { close } from "../../close.ts";
import { resolveKernels } from "../../native/mod.ts";
import type { Lz4Kernel, Native } from "../../native/types.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { blockError, LZ4_BLOCK_MAXIMUM, sequences } from "./block.ts";
import { decodeLz4, type Lz4BlockPoolType } from "./stream.ts";
import type { Lz4DecoderType, Lz4OptionsType, Lz4SequenceDecoderType, Lz4SequenceOptionsType } from "./types.ts";

const operation = "lz4-block";
const controlBytes = Int32Array.BYTES_PER_ELEMENT;
const idle = 0;
const ready = 1;
const running = 2;
const complete = 3;
type ScopeType = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage">;

export interface ParallelLz4OptionsType extends Omit<Lz4OptionsType, "frameBackend"> {
  /** Supply a fresh trusted dedicated Worker. The decoder takes ownership and terminates it. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Transfer owned bytes by default. Select shared to reuse ordinary shared buffers between Workers. */
  readonly transport?: "transfer" | "shared";
  /** Maximum number of admitted block slots. Defaults to two, with an implementation ceiling of four. */
  readonly workers?: number;
  /** Limit on one Worker reply, including startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

/** All block transports use the same bounded read-ahead and reply deadlines. */
export function admitLz4Workers(workers: number, replyTimeoutMs: number): void {
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Parallel LZ4 requires one to four block slots.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid LZ4 block Worker reply timeout.");
  }
}

interface BlockRequestType {
  readonly kind: typeof operation;
  readonly sequence: number;
  readonly length: number;
}

interface TransferJobType extends BlockRequestType {
  readonly bytes: Uint8Array<ArrayBuffer>;
}

interface SharedJobType extends BlockRequestType {
  readonly buffer: SharedArrayBuffer;
  readonly inputBytes: number;
}

interface ReplyType {
  readonly sequence: number;
  readonly bytes?: Uint8Array<ArrayBuffer>;
  readonly shared?: true;
}

/** Both agents derive the same disjoint spans from the fixed-size buffer. */
function sharedSpans(buffer: SharedArrayBuffer, inputBytes: number, outputBytes: number) {
  const capacity = (buffer.byteLength - controlBytes) / 2;
  if (
    !Number.isInteger(capacity) || capacity <= 0 || capacity > LZ4_BLOCK_MAXIMUM ||
    !Number.isInteger(inputBytes) || inputBytes < 0 || inputBytes > capacity ||
    !Number.isInteger(outputBytes) || outputBytes < 0 || outputBytes > capacity
  ) throw new TypeError("Invalid shared LZ4 block spans.");
  return {
    state: new Int32Array(buffer, 0, 1),
    input: new Uint8Array(buffer, controlBytes, inputBytes),
    output: new Uint8Array(buffer, controlBytes + capacity, outputBytes),
  };
}

function sharedSlot(capacity: number): SharedArrayBuffer {
  if (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false) {
    throw new TypeError("Shared LZ4 blocks require SharedArrayBuffer and an isolated browser context.");
  }
  return new SharedArrayBuffer(controlBytes + 2 * capacity);
}

/** Register before asynchronous native initialization so the first request stays with the Worker. */
export function serveLz4BlockWorker(
  scope: ScopeType,
  initialize?: () => Native | Promise<Native>,
): () => void {
  let kernel: Promise<Lz4Kernel> | undefined;
  const portable = resolveKernels().lz4;
  const empty = new Uint8Array();
  const open = () => kernel ??= Promise.resolve().then(initialize).then((native) => resolveKernels(native).lz4);
  const receive = async ({ data }: MessageEvent<TransferJobType | SharedJobType>) => {
    if (data?.kind !== operation) return;
    try {
      if ("buffer" in data) {
        if (!(data.buffer instanceof SharedArrayBuffer)) throw new TypeError("Invalid shared LZ4 block buffer.");
        const { state, input, output } = sharedSpans(data.buffer, data.inputBytes, data.length);
        // Acquire the input publication before reading bytes. A lane runs one request until its reply is received.
        if (Atomics.compareExchange(state, 0, ready, running) !== ready) {
          throw new TypeError("The shared LZ4 block was not published.");
        }
        if (initialize) {
          const decoded = (await open()).decode(input, empty, output.length);
          if (decoded.length !== output.length) throw blockError(9);
          output.set(decoded);
        } else if (sequences(input, 0, output.length, output, empty) !== output.length) {
          throw blockError(9);
        }
        // Release the completed bytes before the stream may copy them into an owned chunk.
        Atomics.store(state, 0, complete);
        scope.postMessage({ sequence: data.sequence, shared: true } satisfies ReplyType);
        return;
      }
      if (
        !(data.bytes instanceof Uint8Array) || !(data.bytes.buffer instanceof ArrayBuffer) ||
        data.bytes.length > LZ4_BLOCK_MAXIMUM || !Number.isInteger(data.length) || data.length < 0 ||
        data.length > LZ4_BLOCK_MAXIMUM
      ) throw new TypeError("Invalid LZ4 block job.");
      const backend = initialize ? await open() : portable;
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

function openPool(
  createWorker: () => DedicatedWorkerType,
  capacity: number,
  timeout: number,
  transport: NonNullable<ParallelLz4OptionsType["transport"]>,
  signal?: AbortSignal,
): Lz4BlockPoolType {
  admitLz4Workers(capacity, timeout);
  if (transport !== "transfer" && transport !== "shared") throw new TypeError("Invalid LZ4 block transport.");
  const lifetime = new AbortController();
  const slots = new Map<number, { worker: DedicatedWorkerType; buffer?: SharedArrayBuffer }>();
  let sequence = 0;
  let retirement: Promise<void> | undefined;
  return {
    capacity,
    async decode(slot, bytes, length, maximum) {
      lifetime.signal.throwIfAborted();
      let active = slots.get(slot);
      if (!active) {
        const buffer = transport === "shared" ? sharedSlot(maximum) : undefined;
        const worker = createWorker();
        if ([...slots.values()].some((entry) => entry.worker === worker)) {
          throw new TypeError("Each LZ4 block slot needs a distinct Worker.");
        }
        active = { worker, ...(buffer ? { buffer } : {}) };
        slots.set(slot, active);
      }
      lifetime.signal.throwIfAborted();
      signal?.throwIfAborted();
      const { worker } = active;
      let { buffer } = active;
      if (buffer && buffer.byteLength < controlBytes + 2 * maximum) {
        // A later member may declare larger blocks. Replace the buffer only after the old reply was copied.
        if (Atomics.load(new Int32Array(buffer, 0, 1), 0) !== idle) {
          throw new TypeError("The shared LZ4 block slot is still in use.");
        }
        buffer = active.buffer = sharedSlot(maximum);
      }
      const index = sequence++;
      if (buffer) {
        const { state, input, output } = sharedSpans(buffer, bytes.length, length);
        if (Atomics.load(state, 0) !== idle) throw new TypeError("The shared LZ4 block slot is still in use.");
        input.set(bytes);
        Atomics.store(state, 0, ready);
        return await requestWorker(
          worker,
          { kind: operation, sequence: index, buffer, inputBytes: bytes.length, length } satisfies SharedJobType,
          "shared LZ4 block",
          lifetime.signal,
          timeout,
          (reply: ReplyType) => {
            if (reply?.sequence !== index || reply.shared !== true || Atomics.load(state, 0) !== complete) {
              throw new TypeError("Invalid shared LZ4 block Worker reply.");
            }
            const owned = output.slice();
            // Only the caller can release the slot after the reply has become an owned result.
            Atomics.store(state, 0, idle);
            return owned;
          },
        );
      }
      return await requestWorker(
        worker,
        {
          kind: operation,
          sequence: index,
          bytes,
          length,
        } satisfies TransferJobType,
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
        const terminations = await Promise.allSettled(
          Array.from(slots.values(), async ({ worker }) => worker.terminate()),
        );
        slots.clear();
        await close([], terminations.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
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
  { createWorker, transport = "transfer", workers = 2, replyTimeoutMs = 30_000, ...options }: ParallelLz4OptionsType,
): Lz4DecoderType {
  return decodeLz4(
    source,
    options,
    undefined,
    openPool(createWorker, workers, replyTimeoutMs, transport, options.signal),
  );
}

/** Options for reusing the same pool across members of an LZ4 sequence. */
export interface ParallelLz4SequenceOptionsType
  extends ParallelLz4OptionsType, Omit<Lz4SequenceOptionsType, "sequenceBackend"> {}

/** Decode independent blocks in parallel and emit complete members in source order. */
export function createParallelLz4SequenceDecoder(
  source: ReadableStream<Uint8Array>,
  { createWorker, transport = "transfer", workers = 2, replyTimeoutMs = 30_000, maxFrames, ...options }:
    ParallelLz4SequenceOptionsType,
): Lz4SequenceDecoderType {
  const pool = openPool(createWorker, workers, replyTimeoutMs, transport, options.signal);
  return decodeLz4(source, options, undefined, pool, { maxFrames });
}
