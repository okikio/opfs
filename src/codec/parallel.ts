/** Buffered fixed DEFLATE encoding over caller-provided dedicated Workers. @module */
import { isBuffer } from "../bytes.ts";
import { close } from "../close.ts";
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
import { adler32 } from "./zlib.ts";
import type { WasmNative } from "../native/wasm.ts";
import {
  createDeflateArena,
  openDeflateLane,
  publishDeflateJob,
  readDeflateJob,
  type SharedDeflateJobType,
} from "../native/shared/deflate.ts";

const maxWorkers = 4;

/** The client owns these fresh endpoints for one encode, including termination. */
export type DeflateWorkerType = Pick<Worker, "postMessage" | "addEventListener" | "removeEventListener" | "terminate">;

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
}

interface ReplyType {
  readonly job: number;
  readonly blocks?: readonly FixedCandidateType[];
  readonly invalid?: true;
  readonly written?: number;
}

type WorkerJobType = BatchType | SharedDeflateJobType;

/** Accepts one batch from a trusted owner of a dedicated endpoint. */
function batchInput({ job, input, offset, length, final }: BatchType): Uint8Array {
  if (
    !Number.isSafeInteger(job) || job < 0 || !Number.isSafeInteger(offset) || offset < 0 ||
    !(isBuffer(input) || (typeof SharedArrayBuffer === "function" && input instanceof SharedArrayBuffer))
  ) {
    throw new TypeError("Invalid DEFLATE Worker batch.");
  }
  fixedBatchBlocks(length, final);
  return new Uint8Array(input, offset, length);
}

/** Prepare the same independent blocks as the native encoder, without applying prior carry. */
function prepare({ job, final }: BatchType, plain: Uint8Array): FixedCandidateType[] {
  const count = fixedBatchBlocks(plain.length, final);
  const block = new FixedBlock(job === 0 ? Math.min(plain.length, blockBytes) : blockBytes);
  return Array.from({ length: count }, (_, index) => {
    const start = index * blockBytes;
    return block.prepare(plain.subarray(start, start + blockBytes), final && index + 1 === count);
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
        scope.postMessage(sharedLane(data.job));
        return;
      }
      const plain = batchInput(data);
      let blocks: readonly FixedCandidateType[];
      if (loadWasm) {
        const native = await (loading ??= loadWasm());
        if (closed) return;
        if (!native.prepareDeflateBatch) throw new TypeError("This Wasm build does not expose fixed DEFLATE batches.");
        blocks = native.prepareDeflateBatch(plain, data.final, data.job === 0);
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
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const off = () => {
      clearTimeout(timer);
      worker.removeEventListener("message", received);
      worker.removeEventListener("error", failed);
      worker.removeEventListener("messageerror", failed);
      signal.removeEventListener("abort", cancelled);
    };
    const fail = (reason: unknown) => {
      off();
      reject(reason);
    };
    const received = ({ data }: MessageEvent<ReplyType>) => {
      try {
        if (data?.job !== batch.job || data.invalid || (!read && !Array.isArray(data.blocks))) {
          throw new TypeError("Invalid DEFLATE Worker reply.");
        }
        const blocks = read ? read(data) : data.blocks!;
        off();
        resolve(blocks);
      } catch (reason) {
        fail(reason);
      }
    };
    const failed = () => fail(new Error("The DEFLATE Worker failed."));
    const cancelled = () => fail(signal.reason);
    const timer = setTimeout(() => fail(new Error("The DEFLATE Worker did not reply in time.")), timeout);
    try {
      signal.addEventListener("abort", cancelled, { once: true });
      worker.addEventListener("message", received);
      worker.addEventListener("error", failed);
      worker.addEventListener("messageerror", failed);
      worker.postMessage(batch, "input" in batch && isBuffer(batch.input) ? [batch.input] : []);
    } catch (reason) {
      fail(reason);
    }
  });
}

/** Append candidates in source order with the same bit carry and stored-block decision as the stream writer. */
class Output {
  readonly #bytes: Uint8Array<ArrayBuffer>;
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

  finish(footer: Uint8Array): Uint8Array<ArrayBuffer> {
    this.#admit(footer.length);
    this.#bytes.set(footer, this.#offset);
    const length = this.#offset + footer.length;
    return length === this.#bytes.length ? this.#bytes : this.#bytes.slice(0, length);
  }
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
  const { bytes, length: capacity } = admitDeflateWrite(source, format, options.maxOutputBytes, true);
  const { createWorker, workers = maxWorkers, memory = "transfer", sharedWasm, replyTimeoutMs = 30_000, signal } =
    options;
  admitDeflateWorkers(workers);
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid DEFLATE Worker reply timeout.");
  }
  if (memory !== "transfer" && memory !== "shared" && memory !== "wasm-shared") {
    throw new TypeError("Invalid DEFLATE Worker memory mode.");
  }
  if (memory === "wasm-shared" && !sharedWasm) throw new TypeError("A shared DEFLATE Wasm module is required.");
  signal?.throwIfAborted();

  const lanes = createWorker && workers > 1
    ? Math.min(workers, maxWorkers, Math.floor(bytes.length / fixedBatchBytes))
    : 0;
  const shared = lanes > 1 && memory === "shared";
  if (shared && typeof SharedArrayBuffer !== "function") throw new TypeError("SharedArrayBuffer is unavailable.");
  const arena = lanes > 1 && memory === "wasm-shared" && sharedWasm
    ? createDeflateArena(sharedWasm, bytes, lanes)
    : undefined;
  const snapshot = arena?.snapshot ??
    (shared ? new Uint8Array(new SharedArrayBuffer(bytes.length)) : new Uint8Array(bytes.length));
  if (!arena) snapshot.set(bytes);
  const output = new Output(deflateHeader(format), capacity);
  const active: DeflateWorkerType[] = [];
  const lifetime = new AbortController();
  const cancel = () => lifetime.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });

  const failure: unknown[] = [];
  try {
    if (createWorker && lanes > 1) {
      for (let at = 0; at < lanes; at++) {
        const worker = createWorker();
        if (active.includes(worker)) throw new TypeError("Each DEFLATE lane needs its own Worker.");
        active.push(worker);
      }
    }
    const jobs = Math.floor(snapshot.length / fixedBatchBytes) + 1;
    const wave = Math.max(active.length, 1);
    let checksum = format === "gzip" ? 0xffffffff : 1;
    for (let from = 0; from < jobs; from += wave) {
      lifetime.signal.throwIfAborted();
      const results = await Promise.all(Array.from({ length: Math.min(wave, jobs - from) }, (_, index) => {
        const job = from + index;
        const start = job * fixedBatchBytes;
        const length = Math.min(fixedBatchBytes, snapshot.length - start);
        const worker = active[index];
        const lane = arena?.lanes[index];
        if (worker && lane) {
          return request(worker, publishDeflateJob(lane, job, from === 0), lifetime.signal, replyTimeoutMs, (reply) => {
            if (!Number.isInteger(reply.written) || reply.written === 0) {
              throw new TypeError("Invalid shared DEFLATE Worker extent.");
            }
            return readDeflateJob(lane, { job, written: reply.written! }, length, job + 1 === jobs);
          });
        }
        const input = worker && !shared ? snapshot.slice(start, start + length).buffer : snapshot.buffer;
        const batch = { job, input, offset: worker && !shared ? 0 : start, length, final: job + 1 === jobs };
        return worker ? request(worker, batch, lifetime.signal, replyTimeoutMs) : prepare(batch, batchInput(batch));
      }));
      lifetime.signal.throwIfAborted();
      for (const [index, blocks] of results.entries()) {
        const job = from + index;
        const start = job * fixedBatchBytes;
        const size = Math.min(fixedBatchBytes, snapshot.length - start);
        const final = job + 1 === jobs;
        const count = fixedBatchBlocks(size, final);
        if (blocks.length !== count) throw new TypeError("Invalid DEFLATE Worker block count.");
        for (let block = 0; block < count; block++) {
          const offset = start + block * blockBytes;
          output.append(blocks[block]!, snapshot.subarray(offset, offset + blockBytes), final && block + 1 === count);
        }
      }
      // Charge checksum work by wave so a large member has no full-input pause at EOF.
      const plain = snapshot.subarray(from * fixedBatchBytes, (from + wave) * fixedBatchBytes);
      if (format === "gzip") checksum = crc32(plain, checksum);
      else if (format === "deflate") checksum = adler32(plain, checksum);
    }
    return output.finish(deflateFooter(format, checksum, snapshot.length));
  } catch (reason) {
    failure.push(reason);
    throw reason;
  } finally {
    signal?.removeEventListener("abort", cancel);
    lifetime.abort();
    await close(active.map((worker) => () => worker.terminate()), failure);
  }
}
