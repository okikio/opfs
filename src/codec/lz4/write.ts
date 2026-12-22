/** Produces one ordered LZ4 frame from a bounded plaintext stream. @module */
import { isBytes, toView } from "../../bytes.ts";
import { close } from "../../close.ts";
import { assertInteger, createFormatLedger, type FormatWorkType } from "../../format/budget.ts";
import { FormatError, invalid } from "../../format/error.ts";
import {
  admitLz4Threads,
  type CreateLz4Writer,
  lz4DictionarySuffix,
  type Lz4WriterSessionType,
  type Lz4WriteStepType,
} from "../../native/lz4.ts";
import { hash32, LZ4_BLOCK_MAXIMUM, LZ4_LEGACY_BLOCK_BYTES, LZ4_LEGACY_MAGIC, XxHash32 } from "./block.ts";
import { literalBlockBytes, Lz4MatchTable, writeLiteralBlock } from "./encode.ts";
import type {
  Lz4EncodeResultType,
  Lz4EncoderOptionsType,
  Lz4EncoderType,
  Lz4LegacyEncoderOptionsType,
} from "./types.ts";

/** One owned payload in wire form. Stored payloads contain the original plaintext bytes. */
export interface Lz4WriteBlockType {
  readonly bytes: Uint8Array;
  readonly stored: boolean;
}

/** One job per slot. Closing aborts pending replies and retires the Workers. */
export interface Lz4WritePoolType {
  readonly capacity: number;
  readonly supportsDictionary?: true;
  readonly supportsLinked?: true;
  encode(
    slot: number,
    plain: Uint8Array<ArrayBuffer>,
    blockBytes: number,
    history?: Uint8Array<ArrayBuffer>,
    linked?: boolean,
  ): Promise<Lz4WriteBlockType>;
  close(reason?: unknown): Promise<void>;
}

/** A writer owns at most one upstream snapshot, one plaintext block and one packet waiting to drain. */
export function createLz4Encoder(
  source: ReadableStream<Uint8Array>,
  options: Lz4EncoderOptionsType = {},
): Lz4EncoderType {
  return writeLz4(source, options);
}

/** Write a legacy LZ4Demo frame, with independent 8 MiB blocks and EOF as its terminator. */
export function createLegacyLz4Encoder(
  source: ReadableStream<Uint8Array>,
  options: Lz4LegacyEncoderOptionsType = {},
): Lz4EncoderType {
  return writeLz4(source, options, undefined, true);
}

export function writeLz4(
  source: ReadableStream<Uint8Array>,
  options: Lz4EncoderOptionsType,
  workers?: Lz4WritePoolType,
  legacy = false,
): Lz4EncoderType {
  const {
    blockBytes: modernBlockBytes = 65536,
    blockMode = "independent",
    encoderBackend = "portable",
    native,
    nativeWorkers,
    strategy = "fast",
    dictionary,
    blockChecksum = !legacy,
    contentChecksum = !legacy,
    contentSize,
    maxBlocks = 100000,
    maxInputChunkBytes = 65536,
    outputChunkBytes = 65536,
    maxSourceBytes = 64 * 1024 * 1024,
    maxDecodedBytes = 64 * 1024 * 1024,
    maxOutputBytes = 64 * 1024 * 1024,
    ledger: shared,
    signal,
  } = options;
  if (encoderBackend !== "native" && encoderBackend !== "portable") {
    throw new TypeError("Invalid LZ4 encoder backend.");
  }
  if (nativeWorkers !== undefined) {
    admitLz4Threads(nativeWorkers);
    if (encoderBackend !== "native") throw new TypeError("LZ4 native threads require the native writer backend.");
  }
  const blockBytes = legacy ? LZ4_LEGACY_BLOCK_BYTES : modernBlockBytes;
  const blockCode = [65536, 262144, 1048576, LZ4_BLOCK_MAXIMUM].indexOf(modernBlockBytes);
  if (legacy) {
    if (
      options.blockBytes !== undefined || blockMode !== "independent" || dictionary !== undefined ||
      blockChecksum || contentChecksum || contentSize !== undefined || nativeWorkers !== undefined || workers
    ) throw new TypeError("Legacy LZ4 uses fixed independent blocks without checksums, presets, or a size field.");
  } else if (blockCode < 0) throw new RangeError("Invalid LZ4 encoder block size.");
  if (blockMode !== "linked" && blockMode !== "independent") throw new TypeError("Invalid LZ4 block mode.");
  const linked = blockMode === "linked";
  if (linked && workers && !workers.supportsLinked) {
    throw new TypeError("This LZ4 Worker writer needs independent blocks.");
  }
  if (strategy !== "fast" && strategy !== "stored") throw new TypeError("Invalid LZ4 encoding strategy.");
  if (typeof blockChecksum !== "boolean" || typeof contentChecksum !== "boolean") {
    throw new TypeError("Invalid LZ4 checksum option.");
  }
  assertInteger(maxBlocks, "LZ4 maximum blocks");
  assertInteger(maxInputChunkBytes, "LZ4 input chunk limit");
  assertInteger(outputChunkBytes, "LZ4 output chunk size");
  if (!maxInputChunkBytes || !outputChunkBytes || outputChunkBytes > 65536) {
    throw new RangeError("LZ4 chunk limits must be positive and the output chunk cannot exceed 64 KiB.");
  }
  if (contentSize !== undefined) {
    assertInteger(contentSize, "LZ4 content size");
    if (
      contentSize > Math.min(maxSourceBytes, maxDecodedBytes)
    ) {
      throw new FormatError("budget-exceeded", "LZ4 declared content size exceeds the input budget.");
    }
  }
  signal?.throwIfAborted();
  if (dictionary !== undefined && (typeof dictionary !== "object" || dictionary === null)) {
    throw new TypeError("Invalid LZ4 write dictionary.");
  }
  const dictionaryId = dictionary?.id;
  if (
    dictionaryId !== undefined && (!Number.isInteger(dictionaryId) || dictionaryId < 0 || dictionaryId > 0xffffffff)
  ) {
    throw new RangeError("The LZ4 dictionary ID must be an unsigned 32-bit integer.");
  }
  if (dictionary && workers && !workers.supportsDictionary) {
    throw new TypeError("This LZ4 writer cannot encode with a preset dictionary.");
  }
  let history = dictionary ? lz4DictionarySuffix(dictionary.bytes).slice() : new Uint8Array();
  let open: CreateLz4Writer | undefined;
  if (encoderBackend === "native") {
    if (legacy) {
      const create = native?.createLegacyLz4Writer;
      if (!create) throw new TypeError("This backend has no native legacy LZ4 writer.");
      open = (limits) => create.call(native, limits);
    } else if (dictionary) {
      const create = native?.createLz4DictionaryWriter;
      if (!create) throw new TypeError("This backend has no native LZ4 dictionary writer.");
      open = (limits = {}) =>
        create.call(native, limits, {
          bytes: history,
          ...(dictionaryId === undefined ? {} : { id: dictionaryId }),
        }, nativeWorkers);
    } else {
      const create = nativeWorkers === undefined ? native?.createLz4Writer : native?.createLz4ThreadedWriter;
      if (!create) throw new TypeError("This backend has no matching native LZ4 writer.");
      open = (limits) => create.call(native, limits, nativeWorkers);
    }
  }
  const ledger = createFormatLedger({ ...options, maxOutputBytes });
  const reserve = (kind: keyof FormatWorkType, count: number) => {
    ledger.reserve(kind, count);
    shared?.reserve(kind, count);
  };
  const completion = Promise.withResolvers<Lz4EncodeResultType>();
  void completion.promise.catch(() => {});
  const stoppedReason = new Error("The LZ4 encoder has stopped.");
  let phase: "header" | "blocks" | "end" = "header";
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let sourceDone = false;
  let sourceFailed = false;
  let stopped = false;
  let retirement: Promise<void> | undefined;
  const empty = new Uint8Array();
  let held = empty;
  let offset = 0;
  let admittedOffset = 0;
  let writer: Lz4WriterSessionType | undefined;
  let nativeStatus: Lz4WriteStepType["status"] = "output";
  let nativeConsumed = 0;
  let nativeEmitted = 0;
  let nativeAdmitted = 0;
  let block: Uint8Array<ArrayBuffer> | undefined;
  let candidate: Uint8Array | undefined;
  let matches: Lz4MatchTable | undefined;
  let content: XxHash32 | undefined;
  let packet = empty;
  let emitted = 0;
  let compressedBlocks = 0;
  let storedBlocks = 0;
  let control: ReadableStreamDefaultController<Uint8Array>;

  const assertActive = () => {
    signal?.throwIfAborted();
    if (stopped) throw stoppedReason;
  };
  const result = (status: Lz4EncodeResultType["status"]): Lz4EncodeResultType => ({
    status,
    compressedBlocks,
    storedBlocks,
    work: ledger.inspect(),
  });
  const retire = (reason?: unknown): Promise<void> =>
    retirement ??= Promise.resolve().then(async () => {
      signal?.removeEventListener("abort", onAbort);
      try {
        await close([
          () => workers?.close(reason),
          () => writer?.[Symbol.dispose](),
          () => sourceDone || sourceFailed ? undefined : reader?.cancel(reason),
          () => reader?.releaseLock(),
        ]);
      } finally {
        reader = undefined;
        writer = undefined;
        queue.length = 0;
        held = packet = history = empty;
        block =
          candidate =
          matches =
          content =
            undefined;
      }
    });
  const fail = async (reason: unknown) => {
    try {
      await close([() => retire(reason)], [reason]);
    } catch (error) {
      control.error(error);
      completion.reject(error);
    }
  };
  const onAbort = () => {
    if (stopped) return;
    stopped = true;
    control.error(signal?.reason);
    void fail(signal?.reason);
  };

  /** Keep producer chunk boundaries out of the encoded format, charging each acquisition once. */
  const more = async () => {
    while (offset === held.length) {
      assertActive();
      if (sourceDone) return false;
      held = empty;
      offset = admittedOffset = 0;
      reader ??= source.getReader();
      reserve("requests", 1);
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch (reason) {
        sourceFailed = true;
        throw reason;
      }
      assertActive();
      if (next.done) {
        sourceDone = true;
        return false;
      }
      if (!isBytes(next.value)) throw invalid("LZ4 encoder source returned a non-byte chunk.");
      const bytes = toView(next.value);
      if (bytes.length > maxInputChunkBytes) {
        throw new FormatError("budget-exceeded", "LZ4 encoder source chunk exceeds its limit.");
      }
      if (contentSize !== undefined && bytes.length > contentSize - ledger.inspect().sourceBytes) {
        throw invalid("LZ4 input exceeds its declared content size.");
      }
      reserve("sourceBytes", bytes.length);
      held = new Uint8Array(bytes);
    }
    return true;
  };

  /** Charge the entire packet before allocation, so no part of a refused packet reaches the caller. */
  function allocate(length: number) {
    reserve("outputBytes", length);
    return new Uint8Array(length);
  }
  function header() {
    phase = "blocks";
    if (legacy) {
      const out = allocate(4);
      new DataView(out.buffer).setUint32(0, LZ4_LEGACY_MAGIC, true);
      return out;
    }
    const sizeBytes = contentSize === undefined ? 0 : 8;
    const out = allocate(7 + sizeBytes + (dictionaryId === undefined ? 0 : 4));
    const view = new DataView(out.buffer);
    view.setUint32(0, 0x184d2204, true);
    out[4] = (linked ? 0x40 : 0x60) | (blockChecksum ? 0x10 : 0) | (contentSize !== undefined ? 8 : 0) |
      (contentChecksum ? 4 : 0) |
      (dictionaryId === undefined ? 0 : 1);
    out[5] = (blockCode + 4) << 4;
    if (contentSize !== undefined) view.setBigUint64(6, BigInt(contentSize), true);
    if (dictionaryId !== undefined) view.setUint32(6 + sizeBytes, dictionaryId, true);
    out[out.length - 1] = (hash32(out.subarray(4, -1)) >>> 8) & 255;
    return out;
  }
  let blocks = 0;

  /** Reserve a block before copying it. Only one scanner ever advances the source or content checksum. */
  async function readBlock(reuse: boolean): Promise<Uint8Array<ArrayBuffer> | undefined> {
    let length = 0;
    let plain: Uint8Array<ArrayBuffer> | undefined = reuse ? block : undefined;
    while (length < blockBytes && await more()) {
      if (!length && blocks >= maxBlocks) {
        throw new FormatError("budget-exceeded", "LZ4 encoder exceeds its block limit.");
      }
      const take = Math.min(blockBytes - length, held.length - offset);
      reserve("decodedBytes", take);
      plain ??= new Uint8Array(Math.min(blockBytes, contentSize ?? blockBytes));
      plain.set(held.subarray(offset, offset + take), length);
      offset += take;
      length += take;
    }
    assertActive();
    if (sourceDone && contentSize !== undefined && ledger.inspect().sourceBytes !== contentSize) {
      throw invalid("LZ4 input ended before its declared content size.");
    }
    if (!length) return undefined;
    blocks++;
    if (reuse) block = plain;
    const span = plain!.subarray(0, length);
    if (contentChecksum) (content ??= new XxHash32()).update(span);
    return span;
  }

  function localBlock(plain: Uint8Array): Lz4WriteBlockType {
    const packed = strategy === "fast" && plain.length >= 13
      ? (matches ??= new Lz4MatchTable()).encode(plain, candidate ??= new Uint8Array(plain.length), history)
      : 0;
    return packed ? { bytes: candidate!.subarray(0, packed), stored: false } : { bytes: plain, stored: true };
  }

  function blockPacket({ bytes, stored }: Lz4WriteBlockType) {
    if (legacy && stored) {
      // Legacy frames have no stored-block flag. Emit incompressible input as a legal literal sequence.
      const length = literalBlockBytes(bytes.length);
      const out = allocate(4 + length);
      new DataView(out.buffer).setUint32(0, length, true);
      writeLiteralBlock(bytes, out.subarray(4));
      compressedBlocks++;
      return out;
    }
    const out = allocate(4 + bytes.length + (blockChecksum ? 4 : 0));
    const view = new DataView(out.buffer);
    view.setUint32(0, bytes.length + (stored ? 0x80000000 : 0), true);
    out.set(bytes, 4);
    if (blockChecksum) view.setUint32(4 + bytes.length, hash32(bytes), true);
    if (stored) storedBlocks++;
    else compressedBlocks++;
    return out;
  }

  const queue: Promise<Lz4WriteBlockType | undefined>[] = [];
  let scan = Promise.resolve();
  let scanEnded = false;
  let dispatched = 0;

  /** Only block acquisition is serialized. Completed jobs wait behind the earlier ones. */
  async function nextParallelBlock(pool: Lz4WritePoolType): Promise<Lz4WriteBlockType | undefined> {
    while (!scanEnded && queue.length < pool.capacity) {
      const slot = dispatched++ % pool.capacity;
      const read = scan.then(async () => {
        if (scanEnded) return undefined;
        const plain = await readBlock(false);
        if (!plain) {
          scanEnded = true;
          return;
        }
        const previous = linked || history.length ? history : undefined;
        // The Worker may transfer its plaintext buffer. Keep the next window separately and
        // capture it in source order before launching this block's match search.
        if (linked && plain.length === blockBytes) history = plain.slice(-65536);
        return { plain, previous };
      });
      scan = read.then(() => {}, () => {
        // The rejecting queue entry carries the failure after the preceding output.
        scanEnded = true;
      });
      const encoded = read.then((job) => {
        assertActive();
        if (!job) return undefined;
        const { plain, previous } = job;
        if (plain.length < 13) return { bytes: plain, stored: true };
        return pool.encode(slot, plain, blockBytes, previous, linked);
      });
      // Later workers can fail while earlier packets are still draining.
      void encoded.catch(() => {});
      queue.push(encoded);
    }
    return await queue.shift();
  }

  async function nextBlock() {
    if (workers) {
      const next = await nextParallelBlock(workers);
      assertActive();
      if (next) return blockPacket(next);
    } else {
      const plain = await readBlock(true);
      assertActive();
      if (plain) {
        const packet = blockPacket(localBlock(plain));
        // Only full blocks can have a successor. Their suffix replaces the entire history.
        if (linked && strategy === "fast" && plain.length === blockBytes) {
          if (history.length !== 65536) history = new Uint8Array(65536);
          history.set(plain.subarray(blockBytes - history.length));
        }
        return packet;
      }
    }
    phase = "end";
    if (legacy) return empty;
    const out = allocate(contentChecksum ? 8 : 4);
    if (contentChecksum) new DataView(out.buffer).setUint32(4, (content ??= new XxHash32()).digest(), true);
    return out;
  }

  /** Hand off an admitted input prefix once. Check the cumulative receipt before exposing any encoded bytes. */
  async function pullNative(): Promise<Uint8Array | undefined> {
    writer ??= open!({
      blockBytes: modernBlockBytes,
      blockMode,
      strategy,
      blockChecksum,
      contentChecksum,
      ...(contentSize === undefined ? {} : { contentSize }),
      maxSourceBytes,
      maxDecodedBytes,
      maxOutputBytes,
      maxBlocks,
    });
    history = empty;
    while (nativeStatus !== "done") {
      if (nativeStatus === "input") await more();
      assertActive();
      // Drain a completed packet before reserving bytes for the next block, even when a producer
      // chunk holds multiple blocks. One native call can borrow at most a 64 KiB span.
      const end = nativeStatus === "input"
        ? Math.min(held.length, offset + 65536, offset + blockBytes - nativeConsumed % blockBytes)
        : offset;
      if (end > offset && compressedBlocks + storedBlocks >= maxBlocks) {
        throw new FormatError("budget-exceeded", "LZ4 encoder exceeds its block limit.");
      }
      if (end > admittedOffset) {
        reserve("decodedBytes", end - admittedOffset);
        admittedOffset = end;
      }
      const span = held.subarray(offset, end);
      const step = writer.step(span, outputChunkBytes, sourceDone);
      const nextEmitted = nativeEmitted + step.bytes.length;
      if (
        !Number.isInteger(step.read) || step.read < 0 || step.read > span.length ||
        step.bytes.length > outputChunkBytes ||
        step.inputBytes !== nativeConsumed + step.read || step.outputBytes < nativeAdmitted ||
        step.outputBytes < nextEmitted || step.compressedBlocks < compressedBlocks ||
        step.storedBlocks < storedBlocks ||
        (legacy && step.storedBlocks !== 0) ||
        step.compressedBlocks + step.storedBlocks > maxBlocks ||
        (step.status === "input" && (sourceDone || step.read !== span.length)) ||
        (step.status === "done" && (!sourceDone || step.outputBytes !== nextEmitted))
      ) throw invalid("Native LZ4 writer returned inconsistent progress.");
      if (step.outputBytes > nativeAdmitted) reserve("outputBytes", step.outputBytes - nativeAdmitted);
      offset += step.read;
      nativeConsumed = step.inputBytes;
      nativeEmitted = nextEmitted;
      nativeAdmitted = step.outputBytes;
      nativeStatus = step.status;
      ({ compressedBlocks, storedBlocks } = step);
      if (step.bytes.length) return step.bytes;
    }
  }

  async function finish(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    try {
      await retire();
    } catch (reason) {
      if (stopped) return;
      stopped = true;
      controller.error(reason);
      completion.reject(reason);
      return;
    }
    if (stopped) return;
    stopped = true;
    controller.close();
    completion.resolve(result("complete"));
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      control = controller;
      signal?.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      try {
        assertActive();
        if (open) {
          const bytes = await pullNative();
          if (!bytes) await finish(controller);
          else {
            assertActive();
            controller.enqueue(bytes);
          }
          return;
        }
        if (emitted === packet.length) {
          if (phase === "end") {
            await finish(controller);
            return;
          }
          // Release a delivered packet before waiting on the producer for another block.
          packet = empty;
          emitted = 0;
          const next = phase === "header" ? header() : await nextBlock();
          assertActive();
          if (!next.length) {
            await finish(controller);
            return;
          }
          packet = next;
        }
        assertActive();
        const end = Math.min(emitted + outputChunkBytes, packet.length);
        // A complete packet is already owned. Split packets copy so later producer progress cannot mutate a chunk.
        controller.enqueue(emitted === 0 && end === packet.length ? packet : packet.slice(emitted, end));
        emitted = end;
      } catch (reason) {
        if (stopped) return;
        stopped = true;
        await fail(reason);
      }
    },
    async cancel(reason) {
      if (stopped) {
        await retirement;
        return;
      }
      stopped = true;
      try {
        await retire(reason);
        completion.resolve(result("cancelled"));
      } catch (error) {
        completion.reject(error);
        throw error;
      }
    },
  }, { highWaterMark: 0 });
  return Object.freeze({ stream, finished: completion.promise });
}
