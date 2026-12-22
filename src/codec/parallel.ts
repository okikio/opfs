/** Fixed DEFLATE encoding over caller-provided dedicated Workers. @module */
import { isBuffer, isBytes } from "../bytes.ts";
import { close } from "../close.ts";
import { type DedicatedWorkerType, requestWorker } from "../worker/request.ts";
import { crc32 } from "../hash.ts";
import { admitDeflateWorkers, admitDeflateWrite, checkDeflateStatus, type DeflateFormat } from "../native/deflate.ts";
import { deflateFooter, deflateHeader, headerBytes, storedHeader } from "./encode.ts";
import {
  blockBytes,
  fitsFixed,
  fixedBatchBlocks,
  fixedBatchBytes,
  FixedBlock,
  type FixedCandidateType,
  fixedCapacity,
} from "./match.ts";
import { adler32, prepareZlibDictionary, type ZlibDictionaryType } from "./zlib.ts";
import { unsupported } from "../format/error.ts";
import type { WasmNative } from "../native/wasm.ts";
import {
  createDeflateArena,
  openDeflateLane,
  publishDeflateJob,
  readDeflateJob,
  type SharedDeflateJobType,
} from "../native/shared/deflate.ts";

export type { DeflateFormat } from "../native/deflate.ts";
export type { ZlibDictionaryType } from "./zlib.ts";

const maxWorkers = 4;

/** The client owns these fresh endpoints for one encode, including termination. */
export type DeflateWorkerType = DedicatedWorkerType;

/** Policy for one complete raw, zlib or gzip stream. */
export interface ParallelDeflateOptionsType {
  /** Starts a dedicated Worker serving this codec. With no factory, the caller runs the portable encoder locally. */
  readonly createWorker?: () => DeflateWorkerType;
  /** Positive worker limit. Defaults to four, the largest count the encoder can use. */
  readonly workers?: number;
  /** Transfer private batches, share a JavaScript input snapshot, or use shared Wasm linear memory. */
  readonly memory?: "transfer" | "shared" | "wasm-shared";
  /** Compiled imported-memory module used when memory is "wasm-shared". */
  readonly sharedWasm?: WebAssembly.Module;
  /** Encoded byte ceiling, including framing. */
  readonly maxOutputBytes?: number;
  /** Preset dictionary for a buffered zlib encode. Only the first block uses it. */
  readonly zlibDictionary?: Uint8Array;
  /** Maximum time from posting a batch to receipt. Default 30 seconds. */
  readonly replyTimeoutMs?: number;
  /** Cancels a pending encode and retires its workers. */
  readonly signal?: AbortSignal;
}

interface BatchType {
  readonly job: number;
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly offset: number;
  readonly length: number;
  readonly final: boolean;
  readonly history?: Uint8Array<ArrayBuffer>;
}

interface ReplyType {
  readonly job: number;
  readonly blocks?: readonly FixedCandidateType[];
  readonly invalid?: true;
  readonly written?: number;
}

type WorkerJobType = BatchType | SharedDeflateJobType;

/** Accepts one batch from a trusted owner of a dedicated endpoint. */
function batchInput({ job, input, offset, length, final, history }: BatchType): Uint8Array {
  if (
    !Number.isSafeInteger(job) || job < 0 || !Number.isSafeInteger(offset) || offset < 0 ||
    (history !== undefined && (job !== 0 || !isBytes(history) || history.length > 32768)) ||
    !(isBuffer(input) || (typeof SharedArrayBuffer === "function" && input instanceof SharedArrayBuffer))
  ) {
    throw new TypeError("Invalid DEFLATE Worker batch.");
  }
  fixedBatchBlocks(length, final);
  return new Uint8Array(input, offset, length);
}

/** Prepare the same independent blocks as the native encoder, without applying prior carry. */
function prepare({ job, final, history }: BatchType, plain: Uint8Array): FixedCandidateType[] {
  const count = fixedBatchBlocks(plain.length, final);
  const block = new FixedBlock(job === 0 ? Math.min(plain.length, blockBytes) : blockBytes);
  return Array.from({ length: count }, (_, index) => {
    const start = index * blockBytes;
    return block.prepare(
      plain.subarray(start, start + blockBytes),
      final && index + 1 === count,
      index === 0 ? history : undefined,
    );
  });
}

/** Select an optional Wasm instance owned by this dedicated Worker. */
export interface DeflateWorkerOptionsType {
  /** Lazily loads the chosen raw or embedded artifact once. Omit this to run TypeScript. */
  readonly loadWasm?: () => Promise<WasmNative>;
}

/** Serve match search on a dedicated Worker scope. The returned function detaches and disposes the backend. */
export function serveDeflateWorker(
  scope: Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage">,
  { loadWasm }: DeflateWorkerOptionsType = {},
): () => Promise<void> {
  let loading: Promise<WasmNative> | undefined;
  let closed = false;
  let busy = false;
  let release: Promise<void> | undefined;
  let sharedLane: ReturnType<typeof openDeflateLane> | undefined;
  const receive = async ({ data }: MessageEvent<WorkerJobType>) => {
    if (closed) return;
    if (busy) {
      scope.postMessage({ job: data?.job, invalid: true } satisfies ReplyType);
      return;
    }
    busy = true;
    try {
      if ("shared" in data) {
        if (data.lane && !sharedLane) sharedLane = openDeflateLane(data.lane);
        else if (data.lane || !sharedLane) throw new TypeError("Invalid shared DEFLATE Worker setup.");
        scope.postMessage(sharedLane(data));
        return;
      }
      const plain = batchInput(data);
      let blocks: readonly FixedCandidateType[];
      if (loadWasm) {
        const native = await (loading ??= loadWasm());
        if (closed) return;
        if (data.history) {
          if (!native.prepareDeflateDictionaryBatch) {
            throw new TypeError("This Wasm build does not expose preset zlib batches.");
          }
          blocks = native.prepareDeflateDictionaryBatch(plain, data.final, data.history);
        } else {
          if (!native.prepareDeflateBatch) {
            throw new TypeError("This Wasm build does not expose fixed DEFLATE batches.");
          }
          blocks = native.prepareDeflateBatch(plain, data.final, data.job === 0);
        }
      } else {
        blocks = prepare(data, plain);
      }
      const reply: ReplyType = { job: data.job, blocks };
      scope.postMessage(reply, [...new Set(blocks.map(({ bytes }) => bytes.buffer))]);
    } catch {
      if (!closed) scope.postMessage({ job: data?.job, invalid: true } satisfies ReplyType);
    } finally {
      busy = false;
    }
  };
  scope.addEventListener("message", receive);
  return () => {
    if (release) return release;
    closed = true;
    scope.removeEventListener("message", receive);
    // Drop the cached instance even if the caller keeps the release function.
    const pending = loading;
    loading = undefined;
    sharedLane = undefined;
    // The request owns a failed startup. Closing only releases a successfully loaded instance.
    return release = (pending ?? Promise.resolve(undefined)).then(
      (native) => native?.[Symbol.dispose](),
      () => {},
    );
  };
}

/** Keep a worker's next reply and teardown paired with its one active job. */
function request(
  worker: DeflateWorkerType,
  batch: WorkerJobType,
  signal: AbortSignal,
  timeout: number,
  read?: (data: ReplyType) => readonly FixedCandidateType[],
): Promise<readonly FixedCandidateType[]> {
  const transfer: Transferable[] = [];
  if ("input" in batch) {
    if (isBuffer(batch.input)) transfer.push(batch.input);
    if (batch.history) transfer.push(batch.history.buffer);
  }
  return requestWorker(worker, batch, "DEFLATE", signal, timeout, (data: ReplyType) => {
    if (data?.job !== batch.job || data.invalid || (!read && !Array.isArray(data.blocks))) {
      throw new TypeError("Invalid DEFLATE Worker reply.");
    }
    return read ? read(data) : data.blocks!;
  }, transfer);
}

/** Append candidates in source order with the same bit carry and stored-block decision as the stream writer. */
class Output {
  #bytes: Uint8Array<ArrayBuffer>;
  readonly #stored = new Uint8Array(headerBytes);
  #offset: number;
  #tail = 0;
  #width = 0;

  constructor(header: Uint8Array, capacity: number) {
    this.#bytes = new Uint8Array(capacity);
    this.#offset = header.length;
    this.#bytes.set(header);
  }

  #admit(size: number): void {
    if (size > this.#bytes.length - this.#offset) checkDeflateStatus(-10);
  }

  append(block: FixedCandidateType, plain: Uint8Array, final: boolean): void {
    if (
      !block || !ArrayBuffer.isView(block.bytes) || !(block.bytes instanceof Uint8Array) ||
      !isBuffer(block.bytes.buffer) || block.bytes.length < 1 || block.bytes.length > fixedCapacity(plain.length) ||
      !Number.isInteger(block.width) || block.width < 0 || block.width > 7 ||
      !Number.isInteger(block.tail) || block.tail < 0 || block.tail >= (1 << block.width)
    ) {
      throw new TypeError("Invalid DEFLATE Worker block.");
    }
    const width = this.#width + block.width;
    const whole = block.bytes.length + (width >>> 3);
    if (!fitsFixed(plain.length, whole, width & 7, this.#width)) {
      const start = storedHeader(this.#stored, plain.length, final, this.#tail, this.#width);
      this.#admit(headerBytes - start + plain.length);
      this.#bytes.set(this.#stored.subarray(start), this.#offset);
      this.#offset += headerBytes - start;
      this.#bytes.set(plain, this.#offset);
      this.#offset += plain.length;
      this.#tail = 0;
      this.#width = 0;
      return;
    }

    this.#admit(whole + Number(final && (width & 7) !== 0));
    let bits = this.#tail;
    if (this.#width === 0) {
      this.#bytes.set(block.bytes, this.#offset);
      this.#offset += block.bytes.length;
    } else {
      for (const byte of block.bytes) {
        bits |= byte << this.#width;
        this.#bytes[this.#offset++] = bits;
        bits >>>= 8;
      }
    }
    bits |= block.tail << this.#width;
    if (width >= 8) {
      this.#bytes[this.#offset++] = bits;
      bits >>>= 8;
    }
    this.#width = width & 7;
    this.#tail = bits;
    if (final && this.#width !== 0) this.#bytes[this.#offset++] = bits;
  }

  /** Allocate the next bounded output wave while retaining bits that straddle the boundary. */
  begin(capacity: number): void {
    this.#offset = 0;
    this.#bytes = new Uint8Array(capacity);
  }

  finish(footer: Uint8Array): Uint8Array<ArrayBuffer> {
    this.#admit(footer.length);
    this.#bytes.set(footer, this.#offset);
    const length = this.#offset + footer.length;
    return this.#bytes.subarray(0, length);
  }
}

/** One operation owns the workers, their pending replies and any imported-memory arena. */
class Batches {
  readonly #options: ParallelDeflateOptionsType;
  readonly #active: DeflateWorkerType[] = [];
  readonly #lifetime = new AbortController();
  readonly #timeout: number;
  readonly limit: number;
  #arena: ReturnType<typeof createDeflateArena> | undefined;
  #history: Uint8Array<ArrayBuffer> | undefined;
  #release: Promise<void> | undefined;

  constructor(options: ParallelDeflateOptionsType, history?: Uint8Array<ArrayBuffer>) {
    const { workers = maxWorkers, memory = "transfer", sharedWasm, replyTimeoutMs = 30_000, signal } = options;
    admitDeflateWorkers(workers);
    if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
      throw new RangeError("Invalid DEFLATE Worker reply timeout.");
    }
    if (memory !== "transfer" && memory !== "shared" && memory !== "wasm-shared") {
      throw new TypeError("Invalid DEFLATE Worker memory mode.");
    }
    if (memory === "wasm-shared" && !sharedWasm) throw new TypeError("A shared DEFLATE Wasm module is required.");
    signal?.throwIfAborted();
    this.#options = options;
    this.#history = history?.length ? history : undefined;
    this.#timeout = replyTimeoutMs;
    this.limit = options.createWorker ? Math.min(workers, maxWorkers) : 1;
  }

  /** The controller stops outstanding jobs before waiting for every owned Worker to retire. */
  close(reason?: unknown): Promise<void> {
    return this.#release ??= (async () => {
      this.#lifetime.abort(reason);
      // A caller-supplied factory may abort synchronously before returning its Worker.
      // Retire after that stack unwinds so the returned endpoint is included.
      await Promise.resolve();
      const retiring = this.#active.splice(0);
      this.#arena = undefined;
      this.#history = undefined;
      await close(retiring.map((worker) => () => worker.terminate()));
    })();
  }

  start(length: number, initial?: Uint8Array): Uint8Array {
    const { createWorker, memory, sharedWasm } = this.#options;
    const count = Math.min(this.limit, Math.floor(length / fixedBatchBytes));
    this.#lifetime.signal.throwIfAborted();
    let snapshot: Uint8Array;
    if (createWorker && count > 1 && memory === "wasm-shared" && sharedWasm) {
      this.#arena = createDeflateArena(sharedWasm, length, count, this.#history);
      this.#history = undefined;
      snapshot = this.#arena.snapshot;
    } else if (createWorker && count > 1 && memory === "shared") {
      if (typeof SharedArrayBuffer !== "function") throw new TypeError("SharedArrayBuffer is unavailable.");
      snapshot = new Uint8Array(new SharedArrayBuffer(length));
    } else {
      snapshot = new Uint8Array(length);
    }
    if (initial) snapshot.set(initial);
    if (createWorker && count > 1) {
      for (let at = 0; at < count; at++) {
        const worker = createWorker();
        if (this.#active.includes(worker)) throw new TypeError("Each DEFLATE lane needs its own Worker.");
        this.#active.push(worker);
        this.#lifetime.signal.throwIfAborted();
      }
    }
    return snapshot;
  }

  get width(): number {
    return Math.max(this.#active.length, 1);
  }

  async append(
    output: Output,
    input: Uint8Array,
    offset: number,
    length: number,
    from: number,
    final: boolean,
  ): Promise<number> {
    const signal = this.#lifetime.signal;
    signal.throwIfAborted();
    const jobs = Math.floor(length / fixedBatchBytes) + Number(final);
    const results = await Promise.all(Array.from({ length: jobs }, (_, index) => {
      const job = from + index;
      const start = offset + index * fixedBatchBytes;
      const size = Math.min(fixedBatchBytes, length - index * fixedBatchBytes);
      const last = final && index + 1 === jobs;
      const worker = this.#active[index];
      const lane = this.#arena?.lanes[index];
      const plain = input.subarray(start, start + size);
      if (worker && lane) {
        return request(
          worker,
          publishDeflateJob(lane, { job, offset: start, length: size, final: last }, from === 0),
          signal,
          this.#timeout,
          (reply) => {
            if (!Number.isInteger(reply.written) || reply.written === 0) {
              throw new TypeError("Invalid shared DEFLATE Worker extent.");
            }
            return readDeflateJob(lane, { job, written: reply.written! }, size, last);
          },
        );
      }
      const history = job === 0 ? this.#history : undefined;
      if (job === 0) this.#history = undefined;
      const batch = {
        job,
        input: plain.buffer,
        offset: plain.byteOffset,
        length: size,
        final: last,
        ...(history ? { history } : {}),
      };
      if (!worker) return prepare(batch, plain);
      const transfer = isBuffer(plain.buffer);
      return request(
        worker,
        transfer ? { ...batch, input: plain.slice().buffer, offset: 0 } : batch,
        signal,
        this.#timeout,
      );
    }));
    signal.throwIfAborted();
    for (const [index, blocks] of results.entries()) {
      const start = offset + index * fixedBatchBytes;
      const size = Math.min(fixedBatchBytes, length - index * fixedBatchBytes);
      const last = final && index + 1 === jobs;
      const count = fixedBatchBlocks(size, last);
      if (blocks.length !== count) throw new TypeError("Invalid DEFLATE Worker block count.");
      for (let block = 0; block < count; block++) {
        const at = start + block * blockBytes;
        output.append(
          blocks[block]!,
          input.subarray(at, Math.min(at + blockBytes, start + size)),
          last && block + 1 === count,
        );
      }
    }
    return jobs;
  }
}

/** Preserve checksum state between ordered waves, independently of the caller's chunk boundaries. */
function updateChecksum(format: DeflateFormat, input: Uint8Array, previous: number): number {
  if (format === "gzip") return crc32(input, previous);
  if (format === "deflate") return adler32(input, previous);
  return previous;
}

/**
 * Write one fixed DEFLATE, zlib or gzip stream with ordered batches. Inputs smaller than two batches
 * take the local path. A Worker factory may supply native module Workers or compatible dedicated endpoints.
 * The caller's input remains attached and the returned bytes are published only on success.
 */
export async function encodeDeflateParallel(
  source: Uint8Array,
  format: DeflateFormat,
  options: ParallelDeflateOptionsType = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const { zlibDictionary, ...policy } = options;
  if (zlibDictionary !== undefined && format !== "deflate") {
    throw unsupported("Preset dictionary encoding requires zlib framing.");
  }
  const preset = zlibDictionary !== undefined ? prepareZlibDictionary(zlibDictionary) : undefined;
  const identifier = preset?.history.length ? preset.id : undefined;
  const header = deflateHeader(format, identifier);
  const { bytes, length: capacity } = admitDeflateWrite(
    source,
    format,
    policy.maxOutputBytes,
    true,
    identifier === undefined ? 0 : 4,
  );
  const batches = new Batches(policy, preset?.history);
  const output = new Output(header, capacity);
  const signal = options.signal;
  const cancel = () => void batches.close(signal?.reason).catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  const failures: unknown[] = [];
  try {
    const snapshot = batches.start(bytes.length, bytes);
    const total = Math.floor(snapshot.length / fixedBatchBytes) + 1;
    const wave = batches.width;
    let checksum = format === "gzip" ? 0xffffffff : 1;
    for (let from = 0; from < total; from += wave) {
      const offset = from * fixedBatchBytes;
      const length = Math.min(wave * fixedBatchBytes, snapshot.length - offset);
      const final = from + wave >= total;
      await batches.append(output, snapshot, offset, length, from, final);
      checksum = updateChecksum(format, snapshot.subarray(offset, offset + length), checksum);
    }
    const encoded = output.finish(deflateFooter(format, checksum, snapshot.length));
    return encoded.byteLength === encoded.buffer.byteLength ? encoded : encoded.slice();
  } catch (reason) {
    failures.push(reason);
    throw reason;
  } finally {
    signal?.removeEventListener("abort", cancel);
    await close([() => batches.close(failures[0])], failures);
  }
}

/** Open the parallel transform. The owning codec must close the session before cancelling its readable. */
export function openParallelDeflate(
  format: DeflateFormat,
  options: Omit<ParallelDeflateOptionsType, "signal" | "maxOutputBytes" | "zlibDictionary">,
  outputSpan: number,
  maxOutputBytes: number,
  preset?: ZlibDictionaryType,
): {
  codec: TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>;
  close: (reason?: unknown) => Promise<void>;
} {
  const batches = new Batches(options, preset?.history);
  const header = deflateHeader(format, preset?.history.length ? preset.id : undefined);
  let remaining = maxOutputBytes - header.length;
  if (remaining < 0) checkDeflateStatus(-10);
  const footerLength = format === "gzip" ? 8 : format === "deflate" ? 4 : 0;
  const output = new Output(new Uint8Array(), 0);
  const waveBytes = batches.limit * fixedBatchBytes;
  let pending: Uint8Array | undefined;
  let started = false;
  let length = 0;
  let job = 0;
  let size = 0;
  let checksum = format === "gzip" ? 0xffffffff : 1;

  function emit(ready: Uint8Array<ArrayBuffer>, controller: TransformStreamDefaultController<Uint8Array>): void {
    for (let at = 0; at < ready.length; at += outputSpan) controller.enqueue(ready.subarray(at, at + outputSpan));
  }

  async function write(final: boolean, controller: TransformStreamDefaultController<Uint8Array>): Promise<void> {
    if (!started) {
      // Only allocate workers once the stream supplies enough data for separate batches.
      pending = batches.start(final ? length : waveBytes, pending?.subarray(0, length));
      started = true;
    }
    const input = pending!;
    const blocks = Math.floor(length / blockBytes) + Number(final);
    output.begin(Math.min(remaining, length + blocks * headerBytes + (final ? footerLength : 0)));
    job += await batches.append(output, input, 0, length, job, final);
    checksum = updateChecksum(format, input.subarray(0, length), checksum);
    size = (size + length) >>> 0;
    length = 0;
    const ready = output.finish(final ? deflateFooter(format, checksum, size) : new Uint8Array());
    remaining -= ready.length;
    output.begin(0);
    emit(ready, controller);
  }

  const codec = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array>({
    start(controller) {
      emit(header, controller);
    },
    async transform(input, controller) {
      let offset = 0;
      while (offset < input.length) {
        pending ??= new Uint8Array(waveBytes);
        const count = Math.min(waveBytes - length, input.length - offset);
        pending.set(input.subarray(offset, offset + count), length);
        offset += count;
        length += count;
        if (length === waveBytes) await write(false, controller);
      }
    },
    async flush(controller) {
      await write(true, controller);
    },
  });
  return {
    codec,
    close: (reason?: unknown) => {
      pending = undefined;
      output.begin(0);
      return batches.close(reason);
    },
  };
}
