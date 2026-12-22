/** Owns input, admission and completion for portable and foreign LZ4 streams. @module */
import { isBytes, toView } from "../../bytes.ts";
import { close } from "../../close.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { assertInteger, createFormatLedger } from "../../format/budget.ts";
import type { FormatWorkType } from "../../format/budget.ts";
import type {
  Lz4DictionarySessionType,
  Lz4FrameOfferType,
  Lz4SequenceLimitsType,
  Lz4SequenceOfferType,
} from "../../native/lz4.ts";
import { resolveKernels } from "../../native/mod.ts";
import {
  hash32,
  LZ4_BLOCK_MAXIMUM,
  LZ4_LEGACY_BLOCK_BYTES,
  LZ4_LEGACY_MAGIC,
  LZ4_LEGACY_PACKED_MAXIMUM,
} from "./block.ts";
import type {
  Lz4DecoderType,
  Lz4HeaderType,
  Lz4OptionsType,
  Lz4ResultType,
  Lz4SequenceDecoderType,
  Lz4SequenceResultType,
} from "./types.ts";
/** One managed foreign stream owns its decoder and any dedicated Worker. */
export type OpenLz4StreamType<Offer extends Lz4FrameOfferType | Lz4SequenceOfferType = Lz4FrameOfferType> = (
  limits: Lz4SequenceLimitsType,
  capacity: { readonly input: number; readonly output: number },
) => {
  offer(
    input: Uint8Array,
    capacity: number,
    final: boolean,
    grant?: number,
  ): Offer | Promise<Offer>;
  readonly dictionary?:
    | (Pick<Lz4DictionarySessionType, "enable"> & { provide(bytes?: Uint8Array): void | Promise<void> })
    | undefined;
  close(reason?: unknown): void | Promise<void>;
};

const windowBytes = 65536;
const modernMagic = 0x184d2204;

/** A skippable record carries its index in the low four magic bits. */
function isSkippableMagic(magic: number): boolean {
  return magic >>> 4 === 0x184d2a5;
}

interface SequencePolicyType {
  readonly maxFrames?: number | undefined;
  readonly allowLegacy?: boolean | undefined;
}

/** Each slot can borrow one admitted block until its reply is drained in stream order. */
export interface Lz4BlockPoolType {
  readonly capacity: number;
  decode(
    slot: number,
    input: Uint8Array<ArrayBuffer>,
    length: number,
    maximum: number,
    previous?: Uint8Array<ArrayBuffer>,
    legacy?: boolean,
  ): Promise<Uint8Array>;
  close(reason?: unknown): Promise<void>;
}

export function decodeLz4(
  source: ReadableStream<Uint8Array>,
  options: Lz4OptionsType,
  openFrame?: OpenLz4StreamType,
  pool?: Lz4BlockPoolType,
  sequence?: undefined,
  legacy?: true,
): Lz4DecoderType;
export function decodeLz4(
  source: ReadableStream<Uint8Array>,
  options: Lz4OptionsType,
  openFrame: OpenLz4StreamType<Lz4SequenceOfferType> | undefined,
  pool: Lz4BlockPoolType | undefined,
  sequence: SequencePolicyType,
): Lz4SequenceDecoderType;
export function decodeLz4(
  source: ReadableStream<Uint8Array>,
  options: Lz4OptionsType,
  openFrame?: OpenLz4StreamType<Lz4FrameOfferType | Lz4SequenceOfferType>,
  pool?: Lz4BlockPoolType,
  sequence?: SequencePolicyType,
  legacy = false,
): { stream: ReadableStream<Uint8Array>; finished: Promise<Lz4ResultType | Lz4SequenceResultType> } {
  options = { ...options };
  if (options.dictionary !== undefined && typeof options.dictionary !== "function") {
    throw new TypeError("An LZ4 dictionary resolver must be a function.");
  }
  const inputMaximum = options.maxInputChunkBytes ?? 65536;
  const allowLegacy = sequence?.allowLegacy === true;
  const blockCeiling = legacy || allowLegacy ? LZ4_LEGACY_BLOCK_BYTES : LZ4_BLOCK_MAXIMUM;
  const blockMaximum = options.maxBlockBytes ?? blockCeiling;
  const blockCount = options.maxBlocks ?? 100000;
  const outputChunk = options.outputChunkBytes ?? 65536;
  const frameCount = sequence?.maxFrames ?? 4096;
  for (const [name, value] of Object.entries({ inputMaximum, blockMaximum, blockCount, outputChunk, frameCount })) {
    assertInteger(value, name);
  }
  if (!inputMaximum || !blockMaximum || !outputChunk || blockMaximum > blockCeiling || outputChunk > 65536) {
    throw new RangeError(
      `LZ4 chunk limits must be positive; block ceiling is ${blockCeiling} bytes and output ceiling 64 KiB.`,
    );
  }
  const ledger = createFormatLedger({ ...options, maxOutputBytes: options.maxOutputBytes ?? 64 * 1024 * 1024 });
  const reserve = (kind: keyof FormatWorkType, count: number): void => {
    ledger.reserve(kind, count);
    options.ledger?.reserve(kind, count);
  };
  const signal = options.signal;
  signal?.throwIfAborted();
  let resolve!: (result: Lz4ResultType | Lz4SequenceResultType) => void;
  let reject!: (reason: unknown) => void;
  const finished = new Promise<Lz4ResultType | Lz4SequenceResultType>((yes, no) => {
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
  let shortLegacyBlock = false;
  let legacyMember = legacy;
  // A legacy member may read its successor's magic as the next size word. The cursor already charged it.
  let nextMagic: number | undefined;
  let memberStart = 0;
  let frames = 0;
  let legacyFrames = 0;
  let verifiedFrames = 0;
  let skippedFrames = 0;
  let skippedBytes = 0;
  let input: Uint8Array = new Uint8Array();
  let inputOffset = 0;
  let pending: Uint8Array = new Uint8Array();
  let pendingOffset = 0;
  const empty = new Uint8Array();
  let preset = empty;
  let history: Uint8Array = empty;
  const parallelMember = () => Boolean(pool && header?.independent);
  // The block decoder and XXH32 can run in a native kernel; the frame and the ledger stay here, so the work charged is
  // the same with every backend.
  const kernel = openFrame ? undefined : resolveKernels(options.native).lz4;
  const content = legacy ? undefined : kernel?.createXxh32();
  let frame: ReturnType<OpenLz4StreamType<Lz4FrameOfferType | Lz4SequenceOfferType>> | undefined;
  let nativeDictionaryId: number | undefined;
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
        input =
          pending =
          history =
          preset =
            empty;
        frame = undefined;
        reader = undefined;
        queue.length = 0;
      }
    });
  const result = (status: "complete" | "cancelled"): Lz4ResultType | Lz4SequenceResultType => {
    const counts = { status, blocks, verifiedBlocks, work: ledger.inspect() };
    if (sequence) {
      return {
        ...counts,
        frames,
        verifiedFrames,
        skippedFrames,
        skippedBytes,
        ...(allowLegacy ? { legacyFrames } : {}),
      };
    }
    return {
      ...counts,
      ...(header ? { header } : {}),
      integrity: legacy
        ? "not-provided"
        : status === "cancelled"
        ? "checksum-pending"
        : header?.contentChecksum
        ? "checksum-verified"
        : "not-provided",
    };
  };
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
  const admitSource = (length: number): void => {
    assertActive();
    // Count bytes already owned by the cursor once. Refuse impossible extents before acquiring more data.
    const additional = Math.max(0, length - (input.length - inputOffset));
    const remaining = (options.maxSourceBytes ?? 64 * 1024 * 1024) - ledger.inspect().sourceBytes;
    if (additional > remaining) {
      throw new FormatError("budget-exceeded", "LZ4 extent exceeds remaining source byte policy.");
    }
  };
  const read = async (length: number): Promise<Uint8Array<ArrayBuffer>> => {
    admitSource(length);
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
  /** Drain skippable payload without allocating a buffer sized by its untrusted extent. */
  const skip = async (length: number): Promise<void> => {
    admitSource(length);
    while (length > 0) {
      if (!await more()) throw invalid("LZ4 skippable frame is truncated.");
      const count = Math.min(length, input.length - inputOffset);
      inputOffset += count;
      length -= count;
    }
  };
  const descriptor = async (): Promise<void> => {
    const flags = await read(2);
    const flg = flags[0]!;
    const bd = flags[1]!;
    if ((flg >>> 6) !== 1 || flg & 2 || bd & 0x8f) throw invalid("LZ4 frame version or reserved bits are invalid.");
    const code = bd >>> 4;
    if (code < 4 || code > 7) throw invalid("LZ4 block-size code is invalid.");
    const blockBytes = [65536, 262144, 1048576, LZ4_BLOCK_MAXIMUM][code - 4]!;
    if (blockBytes > blockMaximum) throw new FormatError("budget-exceeded", "LZ4 frame block maximum exceeds policy.");
    const optional = await read((flg & 8 ? 8 : 0) + (flg & 1 ? 4 : 0));
    const fields = new Uint8Array(2 + optional.length);
    fields.set(flags);
    fields.set(optional, 2);
    if ((await read(1))[0] !== ((hash32(fields) >>> 8) & 255)) {
      throw new FormatError("checksum-mismatch", "LZ4 frame header checksum failed.");
    }
    const view = new DataView(optional.buffer, optional.byteOffset, optional.byteLength);
    const dictionaryId = flg & 1 ? view.getUint32(flg & 8 ? 8 : 0, true) : undefined;
    let contentSize: number | undefined;
    if (flg & 8) {
      const size = view.getBigUint64(0, true);
      if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid("LZ4 content size exceeds safe integer range.");
      contentSize = Number(size);
      const maximum = options.maxDecodedBytes ?? 64 * 1024 * 1024;
      if (contentSize > maximum - decodedBytes) {
        throw new FormatError("budget-exceeded", "LZ4 declared content size exceeds decoded policy.");
      }
    }
    const supplied = options.dictionary?.(dictionaryId);
    assertActive();
    if (dictionaryId !== undefined && supplied === undefined) {
      throw unsupported("LZ4 external dictionary is unavailable.");
    }
    if (supplied !== undefined) {
      if (!isBytes(supplied)) throw new TypeError("The LZ4 dictionary resolver must return bytes.");
      const bytes = toView(supplied);
      preset = new Uint8Array(bytes.subarray(Math.max(0, bytes.length - windowBytes)));
    } else {
      preset = empty;
    }
    if (!(flg & 32)) history = preset;
    header = Object.freeze({
      independent: Boolean(flg & 32),
      blockBytes,
      blockChecksum: Boolean(flg & 16),
      contentChecksum: Boolean(flg & 4),
      ...(contentSize === undefined ? {} : { contentSize }),
      ...(dictionaryId === undefined ? {} : { dictionaryId }),
    });
  };
  /** Legacy metadata is implicit. Only the following size words govern block admission. */
  const openLegacy = (): void => {
    legacyMember = true;
    header = Object.freeze({
      independent: true,
      blockBytes: LZ4_LEGACY_BLOCK_BYTES,
      blockChecksum: false,
      contentChecksum: false,
    });
  };
  const open = async (): Promise<boolean> => {
    if (legacy) {
      if (await word() !== LZ4_LEGACY_MAGIC) throw unsupported("Expected the legacy LZ4 frame magic.");
      openLegacy();
      return true;
    }
    if (!sequence) {
      if (await word() !== modernMagic) {
        throw unsupported("Only one modern LZ4 frame is supported; skippable and legacy frames are refused.");
      }
      await descriptor();
      return true;
    }
    while (nextMagic !== undefined || await more()) {
      if (frames + legacyFrames + skippedFrames >= frameCount) {
        throw new FormatError("budget-exceeded", "LZ4 sequence frame count exceeds maxFrames.");
      }
      const magic = nextMagic ?? await word();
      nextMagic = undefined;
      if (magic === modernMagic) {
        await descriptor();
        return true;
      }
      if (allowLegacy && magic === LZ4_LEGACY_MAGIC) {
        openLegacy();
        return true;
      }
      if (!isSkippableMagic(magic)) {
        throw unsupported(
          allowLegacy ? "Expected a known LZ4 frame magic." : "Expected a modern or skippable LZ4 frame.",
        );
      }
      const length = await word();
      await skip(length);
      assertActive();
      skippedFrames++;
      skippedBytes += length;
    }
    return false;
  };

  /** Read and verify one encoded block. The end marker leaves the footer for ordered completion. */
  const readBlock = async (count: number) => {
    // Legacy completion is EOF at a block boundary. Once a size word starts it must finish.
    if (legacyMember && !await more()) return undefined;
    const encoded = await word();
    if (encoded === 0) return undefined;
    if (
      legacyMember && sequence && (encoded === LZ4_LEGACY_MAGIC || encoded === modernMagic || isSkippableMagic(encoded))
    ) {
      nextMagic = encoded;
      return undefined;
    }
    if (count >= blockCount) throw new FormatError("budget-exceeded", "LZ4 block count exceeds maxBlocks.");
    if (legacyMember) {
      if (shortLegacyBlock) throw invalid("Only the last legacy LZ4 block may be short.");
      if (encoded > LZ4_LEGACY_PACKED_MAXIMUM) throw invalid("Legacy LZ4 compressed block exceeds its format bound.");
      return { raw: false, bytes: await read(encoded) };
    }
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
    if (header!.contentSize !== undefined && decodedBytes - memberStart !== header!.contentSize) {
      throw invalid("LZ4 decoded content size disagrees with header.");
    }
    if (!sequence) {
      if (await more()) throw unsupported("LZ4 concatenated frames and trailing bytes are unsupported.");
      return false;
    }
    // The scanner can have empty queue entries behind the end marker. Drain those continuations
    // before clearing their EOF flag and starting another member on the same source cursor.
    if (parallelMember()) await scan;
    assertActive();
    if (legacyMember) legacyFrames++;
    else frames++;
    if (header!.contentChecksum) verifiedFrames++;
    header = undefined;
    legacyMember = shortLegacyBlock = false;
    memberStart = decodedBytes;
    history = preset = empty;
    content!.reset();
    queue.length = 0;
    scanEnded = false;
    scanned = blocks;
    charged = decodedBytes;
    return false;
  };
  const admit = (raw: boolean, bytes: Uint8Array, historyLength: number, admitted: number): number => {
    const size = raw ? bytes.length : kernel!.measure(bytes, historyLength, header!.blockBytes);
    if (legacyMember) {
      if (!size) throw invalid("Legacy LZ4 blocks must contain plaintext.");
      if (size > blockMaximum) throw new FormatError("budget-exceeded", "Legacy LZ4 block exceeds policy.");
      // The ordered scanner, rather than a Worker reply, determines whether another block may follow.
      shortLegacyBlock = size < LZ4_LEGACY_BLOCK_BYTES;
    }
    if (header!.contentSize !== undefined && size > header!.contentSize - (admitted - memberStart)) {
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
    if (!legacyMember) content?.update(bytes);
  };
  const block = async (): Promise<boolean> => {
    const next = await readBlock(blocks);
    if (!next) return await end();
    const previous = header!.independent ? preset : history;
    const size = admit(next.raw, next.bytes, previous.length, decodedBytes);
    publishBlock(next.raw ? next.bytes : kernel!.decode(next.bytes, previous, size));
    if (!header!.independent) {
      const length = Math.min(windowBytes, history.length + pending.length);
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
        const size = admit(next.raw, next.bytes, preset.length, charged);
        charged += size;
        return { ...next, size };
      });
      scan = read.then(undefined, () => {
        // Keep later scans out of a failed input. The original error stays on its ordered queue entry.
        scanEnded = true;
      }).then(() => {});
      const decoded = read.then((next) => {
        if (!next) return undefined;
        return next.raw
          ? next.bytes
          : pool!.decode(index % capacity, next.bytes, next.size, header!.blockBytes, preset, legacyMember);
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
  /** Publish preceding output before resolving the next member or granting its block. */
  const pullFrame = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<boolean> => {
    if (!frame) {
      frame = openFrame!({
        maxSourceBytes: options.maxSourceBytes ?? 64 * 1024 * 1024,
        maxDecodedBytes: options.maxDecodedBytes ?? 64 * 1024 * 1024,
        maxBlockBytes: blockMaximum,
        maxBlocks: blockCount,
        ...(sequence ? { maxFrames: frameCount, allowLegacy } : {}),
      }, { input: inputCapacity, output: outputChunk });
      if (options.dictionary) {
        if (!frame.dictionary) throw new TypeError("The native LZ4 decoder does not support dictionaries.");
        frame.dictionary.enable();
      }
    }
    while (true) {
      assertActive();
      if (frameStatus === "done") return false;
      if (frameStatus === "input") await more();
      assertActive();
      if (frameStatus === "dictionary") {
        if (!options.dictionary || !frame.dictionary) throw invalid("Unexpected LZ4 dictionary request.");
        const preset = options.dictionary(nativeDictionaryId);
        assertActive();
        const provided = frame.dictionary.provide(preset);
        if (provided instanceof Promise) await provided;
        assertActive();
      }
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
      if (next.status === "dictionary") nativeDictionaryId = next.dictionaryId;
      if ("frames" in next) {
        const completedLegacy = next.legacyFrames ?? 0;
        if (
          !sequence || next.frames < frames || next.verifiedFrames < verifiedFrames ||
          next.skippedFrames < skippedFrames || next.skippedBytes < skippedBytes ||
          allowLegacy !== (next.legacyFrames !== undefined) || !Number.isInteger(completedLegacy) ||
          completedLegacy < legacyFrames || next.frames + next.skippedFrames + completedLegacy > frameCount ||
          next.skippedBytes > ledger.inspect().sourceBytes
        ) throw invalid("LZ4 native reader returned inconsistent sequence progress.");
        ({ frames, verifiedFrames, skippedFrames, skippedBytes } = next);
        legacyFrames = completedLegacy;
      } else {
        if (sequence) throw invalid("LZ4 native reader returned a frame receipt for a sequence.");
        header ??= next.header && Object.freeze({
          ...next.header,
          ...(nativeDictionaryId === undefined ? {} : { dictionaryId: nativeDictionaryId }),
        });
      }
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
        while (pendingOffset === pending.length) {
          if (!header && !await open()) {
            await finish(controller);
            return;
          }
          // History has its own bounded snapshot; release the consumed block before allocating its successor.
          pending = new Uint8Array();
          pendingOffset = 0;
          if (!await (parallelMember() ? parallelBlock() : block()) && !sequence) {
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
