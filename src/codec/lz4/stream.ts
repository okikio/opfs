/** Owns input, admission and completion for portable and foreign LZ4 streams. @module */
import { isBytes, toView } from "../../bytes.ts";
import { close } from "../../close.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { assertInteger, createFormatLedger } from "../../format/budget.ts";
import type { FormatWorkType } from "../../format/budget.ts";
import type { Lz4FrameLimitsType, Lz4FrameOfferType } from "../../native/lz4.ts";
import { resolveKernels } from "../../native/mod.ts";
import { hash32 } from "./block.ts";
import type { Lz4DecoderType, Lz4HeaderType, Lz4OptionsType, Lz4ResultType } from "./types.ts";
/** One frame session. A foreign stream owns its decoder and any dedicated Worker. */
export type OpenLz4FrameStreamType = (
  limits: Lz4FrameLimitsType,
  capacity: { readonly input: number; readonly output: number },
) => {
  offer(
    input: Uint8Array,
    capacity: number,
    final: boolean,
    grant?: number,
  ): Lz4FrameOfferType | Promise<Lz4FrameOfferType>;
  close(reason?: unknown): void | Promise<void>;
};

/** Each slot can borrow one admitted block until its reply is drained in stream order. */
export interface Lz4BlockPoolType {
  readonly capacity: number;
  decode(slot: number, input: Uint8Array<ArrayBuffer>, length: number, maximum: number): Promise<Uint8Array>;
  close(reason?: unknown): Promise<void>;
}

export function decodeLz4(
  source: ReadableStream<Uint8Array>,
  options: Lz4OptionsType,
  openFrame?: OpenLz4FrameStreamType,
  pool?: Lz4BlockPoolType,
): Lz4DecoderType {
  options = { ...options };
  const inputMaximum = options.maxInputChunkBytes ?? 65536;
  const blockMaximum = options.maxBlockBytes ?? 4 * 1024 * 1024;
  const blockCount = options.maxBlocks ?? 100000;
  const outputChunk = options.outputChunkBytes ?? 65536;
  for (const [name, value] of Object.entries({ inputMaximum, blockMaximum, blockCount, outputChunk })) {
    assertInteger(value, name);
  }
  if (!inputMaximum || !blockMaximum || !outputChunk || blockMaximum > 4 * 1024 * 1024 || outputChunk > 65536) {
    throw new RangeError(
      "LZ4 input/block/output chunk limits must be positive; block ceiling is 4 MiB and output ceiling 64 KiB.",
    );
  }
  const ledger = createFormatLedger({ ...options, maxOutputBytes: options.maxOutputBytes ?? 64 * 1024 * 1024 });
  const reserve = (kind: keyof FormatWorkType, count: number): void => {
    ledger.reserve(kind, count);
    options.ledger?.reserve(kind, count);
  };
  const signal = options.signal;
  signal?.throwIfAborted();
  let resolve!: (result: Lz4ResultType) => void;
  let reject!: (reason: unknown) => void;
  const finished = new Promise<Lz4ResultType>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  // Consumers may read the stream before awaiting completion; retain its rejection without an unhandled-rejection window.
  void finished.catch(() => {});
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let sourceDone = false;
  let sourceFailed = false;
  let stopped = false;
  let cleanup: Promise<void> | undefined;
  let header: Lz4HeaderType | undefined;
  let blocks = 0;
  let verifiedBlocks = 0;
  let decodedBytes = 0;
  let input: Uint8Array = new Uint8Array();
  let inputOffset = 0;
  let pending: Uint8Array = new Uint8Array();
  let pendingOffset = 0;
  let history: Uint8Array = new Uint8Array();
  // The block decoder and XXH32 can run in a native kernel; the frame and the ledger stay here, so the work charged is
  // the same with every backend.
  const kernel = openFrame ? undefined : resolveKernels(options.native).lz4;
  const content = kernel?.createXxh32();
  let frame: ReturnType<OpenLz4FrameStreamType> | undefined;
  let frameStatus: Lz4FrameOfferType["status"] = "input";
  let admission: number | undefined;
  let admittedBytes = 0;
  const inputCapacity = Math.min(inputMaximum, 65536);
  const cancelled = new Error("LZ4 decoder has stopped.");
  let control: ReadableStreamDefaultController<Uint8Array>;
  const assertActive = (): void => {
    signal?.throwIfAborted();
    if (stopped) throw cancelled;
  };
  const retire = (reason?: unknown): Promise<void> =>
    cleanup ??= Promise.resolve().then(async () => {
      signal?.removeEventListener("abort", onAbort);
      try {
        await close([
          () => frame?.close(reason),
          () => pool?.close(reason),
          () => content?.[Symbol.dispose]?.(),
          () => sourceDone || sourceFailed ? undefined : reader?.cancel(reason),
          () => reader?.releaseLock(),
        ]);
      } finally {
        input = pending = history = new Uint8Array();
        frame = undefined;
        reader = undefined;
        queue.length = 0;
      }
    });
  const result = (status: "complete" | "cancelled"): Lz4ResultType => ({
    status,
    ...(header ? { header } : {}),
    blocks,
    verifiedBlocks,
    integrity: status === "cancelled"
      ? "checksum-pending"
      : header?.contentChecksum
      ? "checksum-verified"
      : "not-provided",
    work: ledger.inspect(),
  });
  const onAbort = (): void => {
    if (stopped) return;
    stopped = true;
    control.error(signal?.reason);
    void close([() => retire(signal?.reason)], [signal?.reason]).then(() => reject(signal?.reason), reject);
  };
  /** Only one bounded producer snapshot is retained. Acquisition is charged before copying into our memory. */
  const more = async (): Promise<boolean> => {
    while (inputOffset === input.length) {
      assertActive();
      if (sourceDone) return false;
      input = new Uint8Array();
      inputOffset = 0;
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
        input = new Uint8Array();
        inputOffset = 0;
        return false;
      }
      if (!isBytes(next.value)) throw invalid("LZ4 source returned a non-byte chunk.");
      const bytes = toView(next.value);
      if (bytes.length > inputMaximum) {
        throw new FormatError("budget-exceeded", "LZ4 source chunk exceeds maxInputChunkBytes.");
      }
      reserve("sourceBytes", bytes.length);
      input = new Uint8Array(bytes);
      inputOffset = 0;
    }
    return true;
  };
  const read = async (length: number): Promise<Uint8Array<ArrayBuffer>> => {
    assertActive();
    // Count bytes already owned by the cursor once. Refuse impossible extents before allocating their contiguous buffer.
    const additional = Math.max(0, length - (input.length - inputOffset));
    const remaining = (options.maxSourceBytes ?? 64 * 1024 * 1024) - ledger.inspect().sourceBytes;
    if (additional > remaining) {
      throw new FormatError("budget-exceeded", "LZ4 extent exceeds remaining source byte policy.");
    }
    const bytes = new Uint8Array(length);
    let position = 0;
    while (position < length) {
      if (!await more()) throw invalid("LZ4 frame is truncated.");
      const count = Math.min(length - position, input.length - inputOffset);
      bytes.set(input.subarray(inputOffset, inputOffset + count), position);
      inputOffset += count;
      position += count;
    }
    return bytes;
  };
  const word = async (): Promise<number> => new DataView((await read(4)).buffer).getUint32(0, true);
  const open = async (): Promise<void> => {
    const magic = await word();
    if (magic !== 0x184d2204) {
      throw unsupported("Only one modern LZ4 frame is supported; skippable and legacy frames are refused.");
    }
    const flags = await read(2);
    const flg = flags[0]!;
    const bd = flags[1]!;
    if ((flg >>> 6) !== 1 || flg & 2 || bd & 0x8f) throw invalid("LZ4 frame version or reserved bits are invalid.");
    const code = bd >>> 4;
    if (code < 4 || code > 7) throw invalid("LZ4 block-size code is invalid.");
    const blockBytes = [65536, 262144, 1048576, 4194304][code - 4]!;
    if (blockBytes > blockMaximum) throw new FormatError("budget-exceeded", "LZ4 frame block maximum exceeds policy.");
    const optional = await read((flg & 8 ? 8 : 0) + (flg & 1 ? 4 : 0));
    const descriptor = new Uint8Array(2 + optional.length);
    descriptor.set(flags);
    descriptor.set(optional, 2);
    if ((await read(1))[0] !== ((hash32(descriptor) >>> 8) & 255)) {
      throw new FormatError("checksum-mismatch", "LZ4 frame header checksum failed.");
    }
    if (flg & 1) throw unsupported("LZ4 dictionary IDs require an unsupported external dictionary profile.");
    let contentSize: number | undefined;
    if (flg & 8) {
      const size = new DataView(optional.buffer).getBigUint64(0, true);
      if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid("LZ4 content size exceeds safe integer range.");
      contentSize = Number(size);
      const maximum = options.maxDecodedBytes ?? 64 * 1024 * 1024;
      if (contentSize > maximum) {
        throw new FormatError("budget-exceeded", "LZ4 declared content size exceeds decoded policy.");
      }
    }
    header = Object.freeze({
      independent: Boolean(flg & 32),
      blockBytes,
      blockChecksum: Boolean(flg & 16),
      contentChecksum: Boolean(flg & 4),
      ...(contentSize === undefined ? {} : { contentSize }),
    });
  };
  /** Read and verify one encoded block. The end marker leaves the footer for ordered completion. */
  const readBlock = async (count: number) => {
    const encoded = await word();
    if (encoded === 0) return undefined;
    if (count >= blockCount) throw new FormatError("budget-exceeded", "LZ4 block count exceeds maxBlocks.");
    const raw = Boolean(encoded & 0x80000000);
    const size = encoded & 0x7fffffff;
    if (size > header!.blockBytes) throw invalid("LZ4 encoded block exceeds declared block maximum.");
    const bytes = await read(size);
    if (header!.blockChecksum && await word() !== kernel!.hash(bytes)) {
      throw new FormatError("checksum-mismatch", "LZ4 encoded block checksum failed.");
    }
    return { raw, bytes };
  };
  const end = async (): Promise<false> => {
    if (header!.contentChecksum && await word() !== content!.digest()) {
      throw new FormatError("checksum-mismatch", "LZ4 complete content checksum failed.");
    }
    if (header!.contentSize !== undefined && decodedBytes !== header!.contentSize) {
      throw invalid("LZ4 decoded content size disagrees with header.");
    }
    if (await more()) throw unsupported("LZ4 concatenated frames and trailing bytes are unsupported.");
    return false;
  };
  const admit = (raw: boolean, bytes: Uint8Array, historyLength: number, admitted: number): number => {
    const size = raw ? bytes.length : kernel!.measure(bytes, historyLength, header!.blockBytes);
    if (header!.contentSize !== undefined && size > header!.contentSize - admitted) {
      throw invalid("LZ4 block exceeds declared remaining content size.");
    }
    reserve("decodedBytes", size);
    return size;
  };
  const publishBlock = (bytes: Uint8Array): void => {
    pending = bytes;
    pendingOffset = 0;
    decodedBytes += bytes.length;
    blocks++;
    if (header!.blockChecksum) verifiedBlocks++;
    content!.update(bytes);
  };
  const block = async (): Promise<boolean> => {
    const next = await readBlock(blocks);
    if (!next) return await end();
    const previous = header!.independent ? new Uint8Array() : history;
    const size = admit(next.raw, next.bytes, previous.length, decodedBytes);
    publishBlock(next.raw ? next.bytes : kernel!.decode(next.bytes, previous, size));
    if (!header!.independent) {
      const length = Math.min(65536, history.length + pending.length);
      const next = new Uint8Array(length);
      const tail = Math.min(pending.length, length);
      next.set(history.subarray(history.length - (length - tail)), 0);
      next.set(pending.subarray(pending.length - tail), length - tail);
      history = next;
    }
    return true;
  };

  const queue: Promise<Uint8Array | undefined>[] = [];
  let scan = Promise.resolve();
  let scanEnded = false;
  let scanned = 0;
  let charged = 0;

  /** Serialize input and budget admission. Decode replies may arrive in any order; the head alone can publish. */
  const parallelBlock = async (): Promise<boolean> => {
    const capacity = pool!.capacity;
    while (!scanEnded && queue.length < capacity) {
      const index = scanned++;
      const read = scan.then(async () => {
        if (scanEnded) return undefined;
        assertActive();
        const next = await readBlock(index);
        if (!next) {
          scanEnded = true;
          return undefined;
        }
        assertActive();
        const size = admit(next.raw, next.bytes, 0, charged);
        charged += size;
        return { ...next, size };
      });
      scan = read.then(undefined, () => {
        // Keep later scans out of a failed input. The original error stays on its ordered queue entry.
        scanEnded = true;
      }).then(() => {});
      const decoded = read.then((next) => {
        if (!next) return undefined;
        return next.raw ? next.bytes : pool!.decode(index % capacity, next.bytes, next.size, header!.blockBytes);
      });
      // A later reply can fail while the reader is still draining earlier bytes.
      void decoded.catch(() => {});
      queue.push(decoded);
    }
    const next = await queue.shift()!;
    assertActive();
    if (!next) return await end();
    publishBlock(next);
    return true;
  };
  /** Pull at most one output span. A pending grant waits until the next pull if output was published. */
  const pullFrame = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<boolean> => {
    frame ??= openFrame!({
      maxSourceBytes: options.maxSourceBytes ?? 64 * 1024 * 1024,
      maxDecodedBytes: options.maxDecodedBytes ?? 64 * 1024 * 1024,
      maxBlockBytes: blockMaximum,
      maxBlocks: blockCount,
    }, { input: inputCapacity, output: outputChunk });
    while (true) {
      assertActive();
      if (frameStatus === "done") return false;
      if (frameStatus === "input") await more();
      assertActive();
      if (admission !== undefined) {
        reserve("decodedBytes", admission);
        admittedBytes += admission;
      }
      const span = input.subarray(inputOffset, inputOffset + inputCapacity);
      const offered = frame.offer(span, outputChunk, sourceDone, admission);
      const next = offered instanceof Promise ? await offered : offered;
      assertActive();
      if (
        next.read > span.length || next.read < 0 || !Number.isInteger(next.read) ||
        next.bytes.length > outputChunk || next.decodedBytes !== admittedBytes ||
        next.blocks < blocks || next.verifiedBlocks < verifiedBlocks || next.verifiedBlocks > next.blocks ||
        (next.status === "input" && (sourceDone || next.read !== span.length)) ||
        (next.status === "done" && (!sourceDone || next.read !== span.length))
      ) throw invalid("LZ4 native reader returned inconsistent frame progress.");
      inputOffset += next.read;
      frameStatus = next.status;
      admission = next.status === "admit" ? next.decodedBlockBytes : undefined;
      header ??= next.header && Object.freeze({ ...next.header });
      blocks = next.blocks;
      verifiedBlocks = next.verifiedBlocks;
      if (next.bytes.length) {
        reserve("outputBytes", next.bytes.length);
        controller.enqueue(next.bytes);
        return true;
      }
    }
  };

  /** Report the same terminal result once the source and the decoder have released their resources. */
  const finish = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
    try {
      await retire();
    } catch (failure) {
      if (stopped) return;
      stopped = true;
      controller.error(failure);
      reject(failure);
      return;
    }
    if (stopped) return;
    stopped = true;
    controller.close();
    resolve(result("complete"));
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      control = controller;
      signal?.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      if (stopped) return;
      try {
        assertActive();
        if (openFrame) {
          if (!await pullFrame(controller)) await finish(controller);
          return;
        }
        if (!header) await open();
        while (pendingOffset === pending.length) {
          // History has its own bounded snapshot; release the consumed block before allocating its successor.
          pending = new Uint8Array();
          pendingOffset = 0;
          if (!await (pool && header!.independent ? parallelBlock() : block())) {
            await finish(controller);
            return;
          }
        }
        assertActive();
        const count = Math.min(outputChunk, pending.length - pendingOffset);
        reserve("outputBytes", count);
        controller.enqueue(pending.slice(pendingOffset, pendingOffset + count));
        pendingOffset += count;
      } catch (reason) {
        if (stopped) return;
        stopped = true;
        try {
          await close([() => retire(reason)], [reason]);
        } catch (failure) {
          controller.error(failure);
          reject(failure);
        }
      }
    },
    async cancel(reason) {
      if (stopped) {
        await cleanup;
        return;
      }
      stopped = true;
      try {
        await retire(reason);
        resolve(result("cancelled"));
      } catch (failure) {
        reject(failure);
        throw failure;
      }
    },
  }, { highWaterMark: 0 });
  return Object.freeze({ stream, finished });
}
