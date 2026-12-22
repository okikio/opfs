/** Runs measured independent LZ4 blocks on dedicated Workers. The frame cursor stays with the stream. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { close } from "../../close.ts";
import { resolveKernels } from "../../native/mod.ts";
import type { Lz4Kernel, Native } from "../../native/types.ts";
import type { WasmLz4BlockWriterType, WasmNative } from "../../native/wasm.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import {
  blockError,
  LZ4_BLOCK_MAXIMUM,
  LZ4_LEGACY_BLOCK_BYTES,
  LZ4_LEGACY_PACKED_MAXIMUM,
  sequences,
} from "./block.ts";
import { Lz4MatchTable } from "./encode.ts";
import { decodeLz4, type Lz4BlockPoolType } from "./stream.ts";
import type {
  Lz4DecoderType,
  Lz4EncoderOptionsType,
  Lz4EncoderType,
  Lz4LegacyEncoderOptionsType,
  Lz4LegacyOptionsType,
  Lz4OptionsType,
  Lz4SequenceDecoderType,
  Lz4SequenceOptionsType,
} from "./types.ts";
import { type Lz4WritePoolType, writeLz4 } from "./write.ts";

export type { WorkerMessageScope } from "../../worker/request.ts";

const operation = "lz4-block";
const encodeOperation = "lz4-write-block";
const controlBytes = Int32Array.BYTES_PER_ELEMENT;
const idle = 0;
const ready = 1;
const running = 2;
const complete = 3;

/** Dedicated Worker factory, concurrency, and transport policy for independent blocks. */
export interface Lz4WorkerOptionsType {
  /** Supply a fresh trusted dedicated Worker. The stream takes ownership and terminates it. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Transfer owned bytes by default. Select shared to reuse ordinary shared buffers between Workers. */
  readonly transport?: "transfer" | "shared";
  /** Maximum number of admitted block slots. Defaults to two, with an implementation ceiling of four. */
  readonly workers?: number;
  /** Limit on one Worker reply, including startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

/** Frame decoding limits and a Worker pool for independently decodable blocks. */
export interface ParallelLz4OptionsType extends Lz4WorkerOptionsType, Omit<Lz4OptionsType, "frameBackend"> {}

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
  readonly previous?: Uint8Array<ArrayBuffer>;
  readonly legacy?: true;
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
function sharedSpans(buffer: SharedArrayBuffer, inputBytes: number, outputBytes: number, maximum = LZ4_BLOCK_MAXIMUM) {
  const capacity = (buffer.byteLength - controlBytes) / 2;
  if (
    !Number.isInteger(capacity) || capacity <= 0 || capacity > maximum ||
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
  scope: WorkerMessageScope,
  initialize?: () => Native | Promise<Native>,
): () => void {
  let kernel: Promise<Lz4Kernel> | undefined;
  const portable = resolveKernels().lz4;
  const empty = new Uint8Array();
  const open = () => kernel ??= Promise.resolve().then(initialize).then((native) => resolveKernels(native).lz4);
  const receive = async ({ data }: MessageEvent<TransferJobType | SharedJobType>) => {
    if (data?.kind !== operation) return;
    try {
      const legacy = data.legacy === true;
      const inputMaximum = legacy ? LZ4_LEGACY_PACKED_MAXIMUM : LZ4_BLOCK_MAXIMUM;
      const outputMaximum = legacy ? LZ4_LEGACY_BLOCK_BYTES : LZ4_BLOCK_MAXIMUM;
      const previous = data.previous ?? empty;
      if (
        !(previous instanceof Uint8Array) || !(previous.buffer instanceof ArrayBuffer) ||
        previous.length > (legacy ? 0 : 65536)
      ) {
        throw new TypeError("Invalid LZ4 block history.");
      }
      if ("buffer" in data) {
        if (!(data.buffer instanceof SharedArrayBuffer)) throw new TypeError("Invalid shared LZ4 block buffer.");
        if (data.length > outputMaximum) throw new TypeError("Invalid LZ4 block output extent.");
        const { state, input, output } = sharedSpans(data.buffer, data.inputBytes, data.length, inputMaximum);
        // Acquire the input publication before reading bytes. A lane runs one request until its reply is received.
        if (Atomics.compareExchange(state, 0, ready, running) !== ready) {
          throw new TypeError("The shared LZ4 block was not published.");
        }
        if (initialize) {
          const decoded = (await open()).decode(input, previous, output.length);
          if (decoded.length !== output.length) throw blockError(9);
          output.set(decoded);
        } else if (sequences(input, previous.length, output.length, output, previous) !== output.length) {
          throw blockError(9);
        }
        // Release the completed bytes before the stream may copy them into an owned chunk.
        Atomics.store(state, 0, complete);
        scope.postMessage({ sequence: data.sequence, shared: true } satisfies ReplyType);
        return;
      }
      if (
        !(data.bytes instanceof Uint8Array) || !(data.bytes.buffer instanceof ArrayBuffer) ||
        data.bytes.length > inputMaximum || !Number.isInteger(data.length) || data.length < 0 ||
        data.length > outputMaximum
      ) throw new TypeError("Invalid LZ4 block job.");
      const backend = initialize ? await open() : portable;
      const decoded = backend.decode(data.bytes, previous, data.length);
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

/** Lazily owns one endpoint per slot. Both codecs retire the same request and Worker resources. */
function openWorkers(
  createWorker: () => DedicatedWorkerType,
  capacity: number,
  timeout: number,
  transport: NonNullable<Lz4WorkerOptionsType["transport"]>,
  signal?: AbortSignal,
) {
  admitLz4Workers(capacity, timeout);
  if (transport !== "transfer" && transport !== "shared") throw new TypeError("Invalid LZ4 block transport.");
  const lifetime = new AbortController();
  const slots = new Map<number, { worker: DedicatedWorkerType; buffer?: SharedArrayBuffer }>();
  let sequence = 0;
  let retirement: Promise<void> | undefined;
  return {
    signal: lifetime.signal,
    open(slot: number, minimum: number, maximum = Infinity) {
      lifetime.signal.throwIfAborted();
      signal?.throwIfAborted();
      let active = slots.get(slot);
      if (!active) {
        const buffer = transport === "shared" ? sharedSlot(minimum) : undefined;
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
      if (
        buffer && (buffer.byteLength < controlBytes + 2 * minimum || buffer.byteLength > controlBytes + 2 * maximum)
      ) {
        // A later member may need a different extent. Replace only after the prior reply was copied.
        if (Atomics.load(new Int32Array(buffer, 0, 1), 0) !== idle) {
          throw new TypeError("The shared LZ4 block slot is still in use.");
        }
        buffer = active.buffer = sharedSlot(minimum);
      }
      return { worker, buffer, index: sequence++ };
    },
    close(reason?: unknown) {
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

function openPool(
  createWorker: () => DedicatedWorkerType,
  capacity: number,
  timeout: number,
  transport: NonNullable<Lz4WorkerOptionsType["transport"]>,
  signal?: AbortSignal,
): Lz4BlockPoolType {
  const workers = openWorkers(createWorker, capacity, timeout, transport, signal);
  return {
    capacity,
    close: workers.close,
    async decode(slot, bytes, length, maximum, previous, legacy) {
      const slotBytes = legacy ? Math.max(bytes.length, length) : maximum;
      const spanMaximum = legacy ? LZ4_LEGACY_PACKED_MAXIMUM : LZ4_BLOCK_MAXIMUM;
      const { worker, buffer, index } = workers.open(slot, slotBytes, spanMaximum);
      const job = {
        kind: operation,
        sequence: index,
        length,
        ...(previous?.length ? { previous } : {}),
        ...(legacy ? { legacy: true as const } : {}),
      } as const;
      if (buffer) {
        const { state, input, output } = sharedSpans(buffer, bytes.length, length, spanMaximum);
        if (Atomics.load(state, 0) !== idle) throw new TypeError("The shared LZ4 block slot is still in use.");
        input.set(bytes);
        Atomics.store(state, 0, ready);
        return await requestWorker(
          worker,
          { ...job, buffer, inputBytes: bytes.length } satisfies SharedJobType,
          "shared LZ4 block",
          workers.signal,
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
        { ...job, bytes } satisfies TransferJobType,
        "LZ4 block",
        workers.signal,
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

/** Legacy sequence limits and a Worker pool for its independent blocks. */
export interface ParallelLegacyLz4OptionsType
  extends Lz4WorkerOptionsType, Omit<Lz4LegacyOptionsType, "frameBackend"> {}

/** Decode one legacy frame using ordered dedicated Worker replies. */
export function createParallelLegacyLz4Decoder(
  source: ReadableStream<Uint8Array>,
  { createWorker, transport = "transfer", workers = 2, replyTimeoutMs = 30_000, ...options }:
    ParallelLegacyLz4OptionsType,
): Lz4DecoderType {
  const pool = openPool(createWorker, workers, replyTimeoutMs, transport, options.signal);
  return decodeLz4(source, options, undefined, pool, undefined, true);
}

/** Options for reusing the same pool across members of an LZ4 sequence. */
export interface ParallelLz4SequenceOptionsType
  extends ParallelLz4OptionsType, Omit<Lz4SequenceOptionsType, "sequenceBackend"> {}

/** Decode independent blocks in parallel and emit complete members in source order. */
export function createParallelLz4SequenceDecoder(
  source: ReadableStream<Uint8Array>,
  { createWorker, transport = "transfer", workers = 2, replyTimeoutMs = 30_000, maxFrames, allowLegacy, ...options }:
    ParallelLz4SequenceOptionsType,
): Lz4SequenceDecoderType {
  const pool = openPool(createWorker, workers, replyTimeoutMs, transport, options.signal);
  return decodeLz4(source, options, undefined, pool, { maxFrames, allowLegacy });
}

interface EncodeRequestType {
  readonly kind: typeof encodeOperation;
  readonly sequence: number;
  readonly inputBytes: number;
  readonly history?: Uint8Array<ArrayBuffer>;
  readonly linked?: true;
  readonly legacy?: true;
}

type EncodeJobType =
  & EncodeRequestType
  & (
    { readonly bytes: Uint8Array<ArrayBuffer> } | { readonly buffer: SharedArrayBuffer }
  );

interface EncodeReplyType {
  readonly sequence: number;
  /** Zero tells the stream to store the plaintext. */
  readonly written?: number;
  readonly acceptedHistory?: true;
  readonly bytes?: Uint8Array<ArrayBuffer>;
}

/**
 * Register one dedicated Worker. Omit the initializer to use the TypeScript matcher.
 * The service lazily acquires and owns a private Wasm instance when an initializer is supplied.
 * Calling the returned function drops the listener and releases the instance and match scratch.
 */
export function serveLz4EncodeWorker(
  scope: WorkerMessageScope,
  initialize?: () => WasmNative | Promise<WasmNative>,
): () => void {
  let stopped = false;
  let busy = false;
  let native: WasmNative | undefined;
  let writer: WasmLz4BlockWriterType | undefined;
  const open = async (legacy: boolean): Promise<WasmLz4BlockWriterType | undefined> => {
    if (!initialize || writer) return writer;
    const loaded = await initialize();
    if (stopped) {
      loaded[Symbol.dispose]();
      return undefined;
    }
    try {
      writer = legacy
        ? loaded.createLegacyLz4BlockWriter?.()
        : history
        ? loaded.createLz4DictionaryBlockWriter?.(history)
        : loaded.createLz4BlockWriter?.();
      if (!writer) throw new TypeError("This Wasm module has no LZ4 block writer.");
      native = loaded;
      return writer;
    } catch (reason) {
      loaded[Symbol.dispose]();
      throw reason;
    }
  };
  let matches: Lz4MatchTable | undefined;
  let scratch = new Uint8Array();
  let history: Uint8Array | undefined;
  let started = false;
  let legacyProfile = false;
  function encode(input: Uint8Array, output: Uint8Array, backend?: WasmLz4BlockWriterType, previous?: Uint8Array) {
    if (!backend) return (matches ??= new Lz4MatchTable()).encode(input, output, previous ?? history);
    if (!previous) return backend.encode(input, output);
    if (!backend.encodeWithHistory) throw new TypeError("This Wasm LZ4 writer does not accept linked history.");
    return backend.encodeWithHistory(input, output, previous);
  }
  const receive = async ({ data }: MessageEvent<EncodeJobType>) => {
    if (data?.kind !== encodeOperation || stopped || busy) return;
    busy = true;
    const { sequence, inputBytes } = data;
    try {
      const legacy = data.legacy === true;
      const maximum = legacy ? LZ4_LEGACY_BLOCK_BYTES : LZ4_BLOCK_MAXIMUM;
      if (!Number.isInteger(inputBytes) || inputBytes < 13 || inputBytes > maximum) {
        throw new TypeError("Invalid LZ4 encode block length.");
      }
      const preset = data.history;
      if ((started && legacy !== legacyProfile) || (legacy && (preset !== undefined || data.linked))) {
        throw new TypeError("Invalid profile change or history for this LZ4 encoder Worker.");
      }
      legacyProfile = legacy;
      if (preset !== undefined) {
        if (
          (started && !data.linked) || !(preset instanceof Uint8Array) ||
          !(preset.buffer instanceof ArrayBuffer) || preset.length > 65536
        ) throw new TypeError("Invalid preset for this LZ4 encoder Worker.");
        // Structured clone gives the Worker its own snapshot on the first block only.
        if (!data.linked) history = preset;
      }
      if (data.linked && !preset) throw new TypeError("Missing linked LZ4 history.");
      started = true;
      const acknowledgement = preset === undefined ? {} : { acceptedHistory: true } as const;
      if ("buffer" in data) {
        if (!(data.buffer instanceof SharedArrayBuffer)) throw new TypeError("Invalid shared LZ4 block buffer.");
        const { state, input, output } = sharedSpans(data.buffer, inputBytes, inputBytes, maximum);
        if (Atomics.compareExchange(state, 0, ready, running) !== ready) {
          throw new TypeError("The shared LZ4 block was not published.");
        }
        const backend = initialize ? await open(legacy) : undefined;
        if (stopped) return;
        const written = encode(input, output, backend, data.linked ? preset : undefined);
        Atomics.store(state, 0, complete);
        scope.postMessage({ sequence, written, ...acknowledgement } satisfies EncodeReplyType);
        return;
      }
      const input = data.bytes;
      if (!(input instanceof Uint8Array) || !(input.buffer instanceof ArrayBuffer) || input.length !== inputBytes) {
        throw new TypeError("Invalid LZ4 encode job.");
      }
      const backend = initialize ? await open(legacy) : undefined;
      if (stopped) return;
      if (scratch.length < inputBytes) scratch = new Uint8Array(inputBytes);
      const written = encode(input, scratch, backend, data.linked ? preset : undefined);
      const bytes = written > 0
        ? scratch.slice(0, written)
        : input.byteOffset === 0 && input.length === input.buffer.byteLength
        ? input
        : input.slice();
      scope.postMessage({ sequence, written, bytes, ...acknowledgement } satisfies EncodeReplyType, [bytes.buffer]);
    } catch {
      if (!stopped) scope.postMessage({ sequence } satisfies EncodeReplyType);
    } finally {
      busy = false;
    }
  };
  scope.addEventListener("message", receive);
  return () => {
    if (stopped) return;
    stopped = true;
    scope.removeEventListener("message", receive);
    try {
      writer?.[Symbol.dispose]();
    } finally {
      native?.[Symbol.dispose]();
      writer = native = undefined;
      scratch = new Uint8Array();
      matches = history = undefined;
    }
  };
}

function writtenBytes(reply: EncodeReplyType, index: number, inputBytes: number, expectsHistory: boolean): number {
  const written = reply?.written;
  if (
    reply?.sequence !== index || written === undefined || !Number.isInteger(written) || written < 0 ||
    written >= inputBytes || (expectsHistory && reply.acceptedHistory !== true)
  ) {
    throw new TypeError("Invalid LZ4 encode Worker reply.");
  }
  return written;
}

/** Work and transport options for the parallel encoder. The Worker service chooses its matcher. */
export interface ParallelLz4EncoderOptionsType
  extends Lz4WorkerOptionsType, Omit<Lz4EncoderOptionsType, "encoderBackend" | "native" | "nativeWorkers"> {}

/**
 * Write one modern LZ4 frame in source order while dedicated Workers compress independent blocks.
 * The stream opens Workers lazily and terminates them at EOF, cancellation or failure. Each slot
 * admits one block. Transfer mode sends owned bytes; shared mode uses two disjoint spans per slot.
 * Stored mode and final blocks shorter than thirteen bytes stay in the caller.
 */
export function createParallelLz4Encoder(
  source: ReadableStream<Uint8Array>,
  options: ParallelLz4EncoderOptionsType,
): Lz4EncoderType {
  return writeParallel(source, options, false);
}

/** Encoding options for legacy blocks assembled in input order. */
export interface ParallelLegacyLz4EncoderOptionsType
  extends Lz4WorkerOptionsType, Omit<Lz4LegacyEncoderOptionsType, "encoderBackend" | "native"> {}

/** Write one legacy frame with dedicated Workers and ordered output. */
export function createParallelLegacyLz4Encoder(
  source: ReadableStream<Uint8Array>,
  options: ParallelLegacyLz4EncoderOptionsType,
): Lz4EncoderType {
  return writeParallel(source, options, true);
}

function writeParallel(
  source: ReadableStream<Uint8Array>,
  { createWorker, transport = "transfer", workers: capacity = 2, replyTimeoutMs: timeout = 30_000, ...options }:
    ParallelLz4EncoderOptionsType,
  legacy: boolean,
): Lz4EncoderType {
  const workers = openWorkers(createWorker, capacity, timeout, transport, options.signal);
  const configured = new Set<number>();
  const pool: Lz4WritePoolType = {
    supportsDictionary: true,
    supportsLinked: true,
    capacity,
    close: workers.close,
    async encode(slot, bytes, maximum, history, linked) {
      const inputBytes = bytes.length;
      const { worker, buffer, index } = workers.open(slot, legacy ? inputBytes : maximum);
      const preset = linked || !configured.has(slot) ? history : undefined;
      configured.add(slot);
      const request = {
        kind: encodeOperation,
        sequence: index,
        inputBytes,
        ...(legacy ? { legacy: true as const } : {}),
        ...(preset ? { history: preset } : {}),
        ...(linked ? { linked: true as const } : {}),
      } as const;
      if (buffer) {
        const { state, input, output } = sharedSpans(
          buffer,
          inputBytes,
          inputBytes,
          legacy ? LZ4_LEGACY_BLOCK_BYTES : undefined,
        );
        if (Atomics.load(state, 0) !== idle) throw new TypeError("The shared LZ4 block slot is still in use.");
        input.set(bytes);
        Atomics.store(state, 0, ready);
        return await requestWorker(
          worker,
          { ...request, buffer } satisfies EncodeJobType,
          "shared LZ4 encode block",
          workers.signal,
          timeout,
          (reply: EncodeReplyType) => {
            const written = writtenBytes(reply, index, inputBytes, preset !== undefined);
            if (Atomics.load(state, 0) !== complete) throw new TypeError("The shared LZ4 encode block is incomplete.");
            const owned = written ? output.slice(0, written) : input.slice();
            Atomics.store(state, 0, idle);
            return { bytes: owned, stored: written === 0 };
          },
        );
      }
      return await requestWorker(
        worker,
        { ...request, bytes } satisfies EncodeJobType,
        "LZ4 encode block",
        workers.signal,
        timeout,
        (reply: EncodeReplyType) => {
          const written = writtenBytes(reply, index, inputBytes, preset !== undefined);
          const bytes = reply.bytes;
          if (
            !(bytes instanceof Uint8Array) || !(bytes.buffer instanceof ArrayBuffer) ||
            bytes.byteOffset !== 0 || bytes.length !== (written || inputBytes) ||
            bytes.buffer.byteLength !== bytes.length
          ) {
            throw new TypeError("Invalid LZ4 encode Worker reply buffer.");
          }
          return { bytes, stored: written === 0 };
        },
        [bytes.buffer],
      );
    },
  };
  return writeLz4(
    source,
    { ...options, encoderBackend: "portable" },
    options.strategy === "stored" ? undefined : pool,
    legacy,
  );
}
