/** Streams one deterministic BZh1 member from a bounded, range-readable source. @module */
import { assertInteger, FormatBudget, type FormatLimitsType, type FormatWorkType } from "../../format/budget.ts";
import { close } from "../../close.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import type { ByteSource } from "../../source.ts";
import type { BzipWriterType, Native } from "../../native/types.ts";
import { admitBzipWorkers, bzipReceiptBytes, type CreateBzipWriter } from "../../native/bzip.ts";
import { createSharedBzipWriteSlots } from "../../native/shared/bzip-write.ts";
import {
  BzipBlocks,
  type BzipEncodedBlockType,
  bzipInputBlockBytes,
  bzipPrepareSteps,
  bzipTransformCapacity,
} from "./encode.ts";

import { type BzipWriteWorkerOptionsType, openBzipWriteWorker } from "./write-worker.ts";

/** Streaming encoding policy, cancellation, and work limits for a BZip2 stream. */
export interface BzipEncoderOptionsType extends FormatLimitsType {
  /** Optional cancellation signal owned by the caller. */
  readonly signal?: AbortSignal;
  /** The portable writer is the default. Native writing requires an explicit binding. */
  readonly encoderBackend?: "portable" | "native";
  /** Binding used when the native writer is selected. */
  readonly native?: Native;
  /** Select one to four native lanes when using the incremental threaded binding. */
  readonly nativeWorkers?: number;
  /** Offload portable block preparation to an explicitly configured Worker pool. */
  readonly worker?: BzipWriteWorkerOptionsType;
  /** Accept a source without stability evidence. Defaults to false. */
  readonly allowUnverifiedSource?: boolean;
  /** Returned byte quantum, 1..65536. Default 65536. */
  readonly outputChunkBytes?: number;
  /** Scratch bytes for source spans, transforms and output. Default 8 MiB. */
  readonly maxMemoryBytes?: number;
  /** Data block count. Defaults to 4096. */
  readonly maxBlocks?: number;
  /** CPU work for sorting, symbol selection and bit writes. Defaults to 256 Mi steps. */
  readonly maxSteps?: number;
  /** Scheduling callback between local sorting passes, before Worker jobs, or on native writer yields. */
  readonly yield?: () => Promise<void>;
}

/** Terminal status and work measured by the BZip2 encoder. */
export interface BzipEncodeResultType {
  /** Complete after the stream trailer has been emitted, or cancelled after a caller stops consumption. */
  readonly status: "complete" | "cancelled";
  /** Cumulative number of completed blocks. */
  readonly blocks: number;
  /** Cumulative algorithm work measured in implementation work units. */
  readonly steps: number;
  /** Peak simultaneous native preparations when nativeWorkers is selected. */
  readonly lanes?: number;
  /** Admitted typed scratch for the member, including the current source and output spans. */
  readonly memoryBytes: number;
  /** Measured work accumulated by the operation, including any work before cancellation. */
  readonly work: FormatWorkType;
}

/** A BZip2 output stream and its independent terminal result. */
export interface BzipEncoderType {
  /** Stream of output bytes. Cancelling the stream stops the operation. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Completion includes final member CRC and padding. Cancellation waits for the active borrowed callback. */
  readonly finished: Promise<BzipEncodeResultType>;
}

// A BZh1 block needs at most nine bits per symbol plus selectors and framing. At our
// 81,920-byte worst-case transformed extent the entire packet fits in this scratch.
const packetBytes = 128 * 1024;

/** Retain an incomplete byte across packets so adjacent blocks need no padding. */
class Bits {
  readonly #bytes: Uint8Array;
  readonly #step: (count: number) => void;
  #end = 0;
  #at = 0;
  #pending = 0;
  #width = 0;
  constructor(length: number, step: (count: number) => void) {
    this.#bytes = new Uint8Array(length);
    this.#step = step;
  }
  get available(): number {
    return this.#end - this.#at;
  }
  write(width: number, value: number): void {
    this.#step(width);
    while (width) {
      const count = Math.min(width, 8 - this.#width);
      width -= count;
      this.#pending = (this.#pending << count) | ((value >>> width) & ((1 << count) - 1));
      this.#width += count;
      if (this.#width === 8) {
        if (this.#end === this.#bytes.length) throw new RangeError("BZip2 packet exceeds its admitted extent.");
        this.#bytes[this.#end++] = this.#pending;
        this.#pending = 0;
        this.#width = 0;
      }
    }
  }
  pad(): void {
    if (this.#width) this.write(8 - this.#width, 0);
  }
  take(count: number): Uint8Array {
    const bytes = this.#bytes.slice(this.#at, this.#at + count);
    this.#at += count;
    if (this.#at === this.#end) this.#at = this.#end = 0;
    return bytes;
  }
}

function frame(bits: Bits, block: BzipEncodedBlockType): void {
  bits.write(24, 0x314159);
  bits.write(24, 0x265359);
  bits.write(32, block.checksum);
  bits.write(1, 0);
  bits.write(24, block.origin);

  const groups = new Uint16Array(16);
  let flags = 0;
  for (const value of block.alphabet) {
    const group = value >>> 4;
    flags |= 1 << (15 - group);
    groups[group]! |= 1 << (15 - (value & 15));
  }
  bits.write(16, flags);
  for (const group of groups) if (group) bits.write(16, group);

  // The format requires at least two tables. Equal fixed-width codes make the
  // canonical code exactly the symbol number, and every selector can use table zero.
  const alphabet = block.alphabet.length + 2;
  const width = Math.ceil(Math.log2(alphabet));
  const selectors = Math.ceil(block.symbols.length / 50);
  bits.write(3, 2);
  bits.write(15, selectors);
  for (let i = 0; i < selectors; i++) bits.write(1, 0);
  for (let tree = 0; tree < 2; tree++) {
    bits.write(5, width);
    for (let symbol = 0; symbol < alphabet; symbol++) bits.write(1, 0);
  }
  for (const symbol of block.symbols) bits.write(width, symbol);
}

/** Encode a stable source into one nonrandomized BZh1 member and borrow the source until finished. */
export function createBzipEncoder(source: ByteSource, options: BzipEncoderOptionsType = {}): BzipEncoderType {
  const { size, stability } = source;
  assertInteger(size, "BZip2 source size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown BZip2 stability evidence.");
  }
  if (!stability && !options.allowUnverifiedSource) {
    throw unsupported("BZip2 requires source stability or explicit unverified-source acceptance.");
  }
  const {
    outputChunkBytes = 65536,
    maxBlocks = 4096,
    maxMemoryBytes = 8 * 1024 * 1024,
    maxSteps = 256 * 1024 * 1024,
    encoderBackend = "portable",
    nativeWorkers,
    signal: external,
    yield: schedule,
  } = options;
  assertInteger(outputChunkBytes, "BZip2 output chunk");
  assertInteger(maxBlocks, "BZip2 maximum blocks");
  assertInteger(maxMemoryBytes, "BZip2 memory limit");
  assertInteger(maxSteps, "BZip2 step limit");
  if (!outputChunkBytes || outputChunkBytes > 65536) throw new RangeError("Invalid BZip2 output chunk size.");
  if (encoderBackend !== "portable" && encoderBackend !== "native") {
    throw new TypeError("Choose the portable or native BZip2 writer.");
  }
  if (encoderBackend === "native" && options.worker) {
    throw new TypeError("Select either the native BZip2 writer or a BZip2 writer Worker.");
  }
  if (nativeWorkers !== undefined) {
    if (encoderBackend !== "native") throw new TypeError("BZip2 nativeWorkers requires the native writer.");
    admitBzipWorkers(nativeWorkers);
  }
  const threaded = options.native?.createBzipThreadedWriter;
  const openNative: CreateBzipWriter | undefined = encoderBackend === "native"
    ? nativeWorkers === undefined
      ? options.native?.createBzipWriter
      : threaded && ((limits) => threaded(limits, nativeWorkers))
    : undefined;
  if (encoderBackend === "native" && !openNative) {
    throw unsupported(
      nativeWorkers === undefined ? "The binding cannot write BZip2." : "The binding has no threaded BZip2 writer.",
    );
  }
  const abort = new AbortController();
  const signal = external ? AbortSignal.any([external, abort.signal]) : abort.signal;
  const budget = new FormatBudget({ size, read: source.read.bind(source) }, options, signal);
  const blockBytes = Math.min(size, bzipInputBlockBytes);
  const capacity = bzipTransformCapacity(blockBytes);
  const workerOptions = options.worker;
  if (workerOptions && typeof workerOptions.createWorker !== "function") {
    throw new TypeError("BZip2 requires a writer Worker factory.");
  }
  const requestedWorkers = workerOptions?.workers ?? 1;
  assertInteger(requestedWorkers, "BZip2 writer Workers");
  if (!requestedWorkers || requestedWorkers > 4) throw new RangeError("BZip2 requires one to four writer Workers.");
  const shared = workerOptions?.backend === "shared-wasm"
    ? createSharedBzipWriteSlots(workerOptions.module)
    : undefined;
  const endpoints = new Set<ReturnType<BzipWriteWorkerOptionsType["createWorker"]>>();
  const openSlot = workerOptions && (() =>
    openBzipWriteWorker(
      {
        ...workerOptions,
        createWorker() {
          const endpoint = workerOptions.createWorker();
          if (endpoints.has(endpoint)) throw new TypeError("Each BZip2 writer slot needs a fresh Worker.");
          endpoints.add(endpoint);
          return endpoint;
        },
      },
      blockBytes,
      shared,
    ));
  const firstSlot = openSlot?.();
  const slots = firstSlot ? [firstSlot] : [];
  const pending: Promise<{ block: BzipEncodedBlockType; steps: number }>[] = [];
  const packet = size ? packetBytes : 14;
  // Each portable slot owns one source extent and one preparation workspace. The encoder shares its packet across slots.
  // A native step can overlap a borrowed source span with its owned copy, and
  // the returned span with the Rust staging buffer.
  // Wasm also holds its output and receipt in linear memory while copying the returned span.
  const wasmOutput = options.native?.backend === "wasm" ? outputChunkBytes + bzipReceiptBytes : 0;
  const hostMemory = 2 * blockBytes + outputChunkBytes + wasmOutput;
  const packetMemory = packet + Math.min(packet, outputChunkBytes);
  const blockMemory = size ? blockBytes + BzipBlocks.memory(capacity) + 1056 + (firstSlot?.memoryBytes ?? 0) : 0;
  const admittedWorkers = firstSlot && blockMemory
    ? Math.max(
      1,
      Math.min(
        requestedWorkers,
        Math.ceil(size / blockBytes),
        Math.floor((maxMemoryBytes - packetMemory) / blockMemory),
      ),
    )
    : 1;
  let memoryBytes = openNative ? hostMemory : packetMemory + admittedWorkers * blockMemory;
  if (memoryBytes > maxMemoryBytes) {
    throw new FormatError("budget-exceeded", "BZip2 encoder scratch exceeds memory policy.");
  }

  let steps = 0;
  let blocks = 0;
  let offset = 0;
  let combined = 0;
  let compression: BzipBlocks | undefined;
  let bits: Bits | undefined;
  let footer = false;
  let writer: BzipWriterType | undefined;
  let offered: Uint8Array = new Uint8Array();
  let inputBytes = 0;
  let outputBytes = 0;
  let nativeDone = false;
  let lanes = 0;
  let needsInput = true;
  let cancelled = false;
  let settled = false;
  let active: Promise<void> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const cancelReason = new Error("BZip2 encoding was cancelled.");
  let resolve!: (result: BzipEncodeResultType) => void;
  let reject!: (reason: unknown) => void;
  const finished = new Promise<BzipEncodeResultType>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  void finished.catch(() => {});
  const step = (count: number): void => {
    signal.throwIfAborted();
    if (count > maxSteps - steps) throw new FormatError("budget-exceeded", "BZip2 encoder step limit exceeded.");
    steps += count;
  };
  const work = {
    step,
    async checkpoint() {
      if (schedule) await schedule();
      signal.throwIfAborted();
    },
  };

  const closeWriter = () => {
    const session = writer;
    writer = undefined;
    session?.[Symbol.dispose]();
  };
  const closeWorkers = async () => {
    pending.length = 0;
    const results = await Promise.allSettled(slots.map((slot) => slot.close()));
    endpoints.clear();
    shared?.close();
    await close([], results.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
  };
  const detach = () => {
    settled = true;
    external?.removeEventListener("abort", onAbort);
    bits = undefined;
    compression = undefined;
    offered = new Uint8Array();
  };
  const complete = async (status: "complete" | "cancelled") => {
    if (settled) return false;
    detach();
    try {
      closeWriter();
      if (firstSlot) await closeWorkers();
      if (!cancelled) signal.throwIfAborted();
      resolve({
        status: cancelled ? "cancelled" : status,
        blocks,
        steps,
        memoryBytes,
        work: budget.inspect(),
        ...(nativeWorkers === undefined ? {} : { lanes }),
      });
      return !cancelled;
    } catch (reason) {
      controller.error(reason);
      reject(reason);
      return false;
    }
  };
  const fail = async (reason: unknown) => {
    if (settled) return;
    detach();
    abort.abort(reason);
    try {
      closeWriter();
      if (firstSlot) await closeWorkers();
    } catch {
      // Preserve the original encoding or cancellation failure.
    }
    controller.error(reason);
    reject(reason);
  };
  const onAbort = () => {
    if (!active) void fail(signal.reason);
  };

  /** Admit one batch ahead. Queue replies in source order, even when work finishes out of order. */
  async function prepareWorkerBlock(): Promise<BzipEncodedBlockType> {
    if (!pending.length && openSlot) {
      const grant = bzipPrepareSteps(blockBytes);
      // Leave enough work for each block's framing as well as its preparation.
      // If the remaining grant is tight, give exactly one block the real remainder.
      const framedGrant = grant + 2048 + 10 * capacity;
      const remaining = maxSteps - steps;
      const count = Math.min(
        admittedWorkers,
        maxBlocks - blocks,
        Math.ceil((size - offset) / blockBytes),
        Math.max(1, Math.floor(remaining / framedGrant)),
      );
      let readOffset = offset;
      for (let index = 0; index < count; index++) {
        const length = Math.min(blockBytes, size - readOffset);
        try {
          budget.decoded(length);
          const plain = await budget.read(readOffset, length);
          await work.checkpoint();
          const slot = slots[index] ?? (slots[index] = openSlot());
          const prepared = slot.prepare(plain, count === 1 ? remaining : grant, signal);
          void prepared.catch(() => {});
          pending.push(prepared);
          readOffset += length;
        } catch (reason) {
          // Report a later source failure only after earlier prepared blocks drain.
          const failed = Promise.reject(reason);
          void failed.catch(() => {});
          pending.push(failed);
          break;
        }
      }
    }
    const prepared = await pending.shift()!;
    step(prepared.steps);
    return prepared.block;
  }

  async function next(): Promise<Uint8Array | undefined> {
    signal.throwIfAborted();
    const starting = bits === undefined;
    if (!bits) {
      bits = new Bits(packet, step);
      bits.write(32, 0x425a6831);
    }
    if (starting || !bits.available) {
      if (offset < size) {
        if (blocks === maxBlocks) throw new FormatError("budget-exceeded", "BZip2 encoder block limit exceeded.");
        const length = Math.min(blockBytes, size - offset);
        let block: BzipEncodedBlockType;
        if (firstSlot) {
          block = await prepareWorkerBlock();
        } else {
          budget.decoded(length);
          const plain = await budget.read(offset, length);
          await work.checkpoint();
          compression ??= new BzipBlocks(capacity);
          block = await compression.prepare(plain, work);
        }
        frame(bits, block);
        combined = (((combined << 1) | (combined >>> 31)) ^ block.checksum) >>> 0;
        blocks++;
        offset += length;
      } else if (!footer) {
        bits.write(24, 0x177245);
        bits.write(24, 0x385090);
        bits.write(32, combined);
        bits.pad();
        footer = true;
      }
    }
    if (!bits.available) return undefined;
    const count = Math.min(bits.available, outputChunkBytes);
    budget.output(count);
    return bits.take(count);
  }

  /** Keep one owned suffix until Rust consumes it. A final span remains final while its packet drains. */
  async function nextNative(open: NonNullable<typeof openNative>): Promise<Uint8Array | undefined> {
    signal.throwIfAborted();
    if (nativeDone) return undefined;
    const workspace = maxMemoryBytes - hostMemory;
    writer ??= open({
      ...budget.limits,
      maxBlocks,
      maxSteps,
      maxMemoryBytes: workspace,
      outputChunkBytes,
    });
    for (;;) {
      if (needsInput && offset < size) {
        if (blocks === maxBlocks) throw new FormatError("budget-exceeded", "BZip2 encoder block limit exceeded.");
        const length = Math.min(blockBytes, size - offset);
        budget.decoded(length);
        offered = new Uint8Array(await budget.read(offset, length));
        offset += length;
      }
      const result = writer.step(offered, outputChunkBytes, offset === size);
      if (
        result.read > offered.length || result.inputBytes !== inputBytes + result.read ||
        result.bytes.length > outputChunkBytes || result.outputBytes !== outputBytes + result.bytes.length ||
        result.steps < steps || result.steps > maxSteps || result.blocks < blocks || result.blocks > maxBlocks ||
        result.memoryBytes > workspace ||
        (nativeWorkers !== undefined &&
          (result.lanes === undefined || result.lanes < lanes || result.lanes > nativeWorkers)) ||
        (result.status === "done" && result.inputBytes !== size) ||
        (result.status !== "done" && !result.read && !result.bytes.length && result.steps === steps)
      ) {
        throw new TypeError("Invalid BZip2 native writer progress.");
      }
      offered = offered.subarray(result.read);
      inputBytes = result.inputBytes;
      outputBytes = result.outputBytes;
      blocks = result.blocks;
      steps = result.steps;
      lanes = result.lanes ?? 0;
      memoryBytes = Math.max(memoryBytes, hostMemory + result.memoryBytes);
      if (result.bytes.length) budget.output(result.bytes.length);
      needsInput = result.status === "input";
      if (result.status === "yield") await work.checkpoint();
      nativeDone = result.status === "done";
      if (result.bytes.length) return result.bytes;
      if (nativeDone) return undefined;
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(control) {
      controller = control;
      external?.addEventListener("abort", onAbort, { once: true });
      if (external?.aborted) onAbort();
    },
    async pull(control) {
      active = Promise.resolve().then(async () => {
        try {
          const bytes = openNative ? await nextNative(openNative) : await next();
          signal.throwIfAborted();
          if (bytes) control.enqueue(bytes);
          else if (await complete("complete")) control.close();
        } catch (reason) {
          if (!(cancelled && reason === cancelReason)) await fail(reason);
        }
      });
      await active;
      active = undefined;
      if (cancelled) await complete("cancelled");
    },
    cancel() {
      cancelled = true;
      abort.abort(cancelReason);
      if (!active) return complete("cancelled").then(() => {});
    },
  }, { highWaterMark: 0 });
  return Object.freeze({ stream, finished });
}
