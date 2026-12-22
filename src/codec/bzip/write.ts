/** Streams one deterministic BZh1 member from a bounded, range-readable source. @module */
import { assertInteger, FormatBudget, type FormatLimitsType, type FormatWorkType } from "../../format/budget.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import type { ByteSource } from "../../source.ts";
import { BzipBlocks, type BzipEncodedBlockType, bzipInputBlockBytes, bzipTransformCapacity } from "./encode.ts";

export interface BzipEncoderOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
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
  /** Optional scheduling callback between complete sorting passes. */
  readonly yield?: () => Promise<void>;
}

export interface BzipEncodeResultType {
  readonly status: "complete" | "cancelled";
  readonly blocks: number;
  readonly steps: number;
  /** Admitted typed scratch for the member, including the current source and output spans. */
  readonly memoryBytes: number;
  readonly work: FormatWorkType;
}

export interface BzipEncoderType {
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
    signal: external,
    yield: schedule,
  } = options;
  assertInteger(outputChunkBytes, "BZip2 output chunk");
  assertInteger(maxBlocks, "BZip2 maximum blocks");
  assertInteger(maxMemoryBytes, "BZip2 memory limit");
  assertInteger(maxSteps, "BZip2 step limit");
  if (!outputChunkBytes || outputChunkBytes > 65536) throw new RangeError("Invalid BZip2 output chunk size.");
  const abort = new AbortController();
  const signal = external ? AbortSignal.any([external, abort.signal]) : abort.signal;
  const budget = new FormatBudget({ size, read: source.read.bind(source) }, options, signal);
  const blockBytes = Math.min(size, bzipInputBlockBytes);
  const capacity = bzipTransformCapacity(blockBytes);
  const packet = size ? packetBytes : 14;
  // BZip2 owns only one source extent, one preparation workspace and the current packet.
  const memoryBytes = packet + (size ? blockBytes + BzipBlocks.memory(capacity) + 1056 : 0) +
    Math.min(packet, outputChunkBytes);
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

  const detach = () => {
    settled = true;
    external?.removeEventListener("abort", onAbort);
    bits = undefined;
    compression = undefined;
  };
  const complete = (status: "complete" | "cancelled") => {
    if (settled) return;
    detach();
    resolve({ status, blocks, steps, memoryBytes, work: budget.inspect() });
  };
  const fail = (reason: unknown) => {
    if (settled) return;
    detach();
    controller.error(reason);
    reject(reason);
  };
  const onAbort = () => {
    if (!active) fail(signal.reason);
  };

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
        budget.decoded(length);
        const plain = await budget.read(offset, length);
        compression ??= new BzipBlocks(capacity);
        await work.checkpoint();
        const block = await compression.prepare(plain, work);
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

  const stream = new ReadableStream<Uint8Array>({
    start(control) {
      controller = control;
      external?.addEventListener("abort", onAbort, { once: true });
      if (external?.aborted) onAbort();
    },
    async pull(control) {
      active = Promise.resolve().then(async () => {
        try {
          const bytes = await next();
          signal.throwIfAborted();
          if (bytes) control.enqueue(bytes);
          else {
            control.close();
            complete("complete");
          }
        } catch (reason) {
          if (!(cancelled && reason === cancelReason)) fail(reason);
        }
      });
      await active;
      active = undefined;
      if (cancelled) complete("cancelled");
    },
    cancel() {
      cancelled = true;
      abort.abort(cancelReason);
      if (!active) complete("cancelled");
    },
  }, { highWaterMark: 0 });
  return Object.freeze({ stream, finished });
}
