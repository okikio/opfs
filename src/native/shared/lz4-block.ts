/** Read and write independent LZ4 blocks in disjoint Wasm lanes that borrow one shared linear memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { close } from "../../close.ts";
import {
  blockError,
  LZ4_BLOCK_MAXIMUM,
  LZ4_LEGACY_BLOCK_BYTES,
  LZ4_LEGACY_PACKED_MAXIMUM,
} from "../../codec/lz4/block.ts";
import {
  admitLz4Workers,
  type ParallelLegacyLz4EncoderOptionsType,
  type ParallelLegacyLz4OptionsType,
  type ParallelLz4EncoderOptionsType,
  type ParallelLz4OptionsType,
} from "../../codec/lz4/parallel.ts";
import { decodeLz4, type Lz4BlockPoolType } from "../../codec/lz4/stream.ts";
import type { Lz4DecoderType, Lz4EncoderType, Lz4SequenceDecoderType } from "../../codec/lz4/types.ts";
import { type Lz4WriteBlockType, type Lz4WritePoolType, writeLz4 } from "../../codec/lz4/write.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import { LZ4_STATUS_BASE } from "../types.ts";
import { createSharedArena, openSharedLane, sharedBuffer } from "./arena.ts";
import { createStreamLane, openSharedStream, serveSharedStream, type SharedStreamLaneType } from "./stream.ts";

export type { WorkerMessageScope } from "../../worker/request.ts";

const kind = "lz4-shared-block";
const operation = "opfs_lz4_decode";
const historyBytes = 65536;
const historyPrefix = Uint32Array.BYTES_PER_ELEMENT;

/** Frame decoding policy for independent block lanes in imported Wasm memory. */
export interface SharedParallelLz4OptionsType extends Omit<ParallelLz4OptionsType, "native" | "transport"> {
  /** Scalar or SIMD Wasm compiled from an artifact that imports shared memory. */
  readonly module: WebAssembly.Module;
}

/** Reserve fixed Wasm spans for subsequent members up to the configured block limit. */
export interface SharedParallelLz4SequenceOptionsType extends SharedParallelLz4OptionsType {
  /** Admit legacy members and reserve room for a legacy literal packet in each lane. */
  readonly allowLegacy?: boolean;
  /** Total number of modern, skippable and admitted legacy members. Defaults to 4096. */
  readonly maxFrames?: number;
}

type Decode = (
  input: number,
  inputBytes: number,
  history: number,
  historyBytes: number,
  output: number,
  outputBytes: number,
) => number;

interface DecodeLaneType extends SharedStreamLaneType {
  /** A u32 extent followed by reserved bytes for the current preset. */
  readonly history?: number;
}

/** Serve independent blocks on one dedicated Worker lane. Neither decoding nor the reply allocates in Wasm. */
export function serveSharedLz4BlockWorker(scope: WorkerMessageScope): () => void {
  return serveSharedStream<DecodeLaneType>(scope, kind, (lane) => {
    const decode = openSharedLane(lane, operation)[operation] as Decode;
    const history = lane.history === undefined
      ? undefined
      : new DataView(sharedBuffer(lane.memory), lane.history, historyPrefix);
    return {
      step({ length, capacity }) {
        const size = history?.getUint32(0, true) ?? 0;
        if (size > historyBytes) throw new TypeError("Invalid shared Wasm LZ4 history extent.");
        return decode(
          lane.input,
          length,
          lane.history === undefined ? 0 : lane.history + historyPrefix,
          size,
          lane.output,
          capacity,
        );
      },
      close() {},
    };
  });
}

interface LaneRequestType<Result, Argument> {
  step(bytes: Uint8Array, capacity: number, final: boolean, argument?: Argument): Promise<Result>;
  close(reason?: unknown): Promise<void>;
}

/** Open lazily and retire the arena as a unit. An interrupted Worker never reuses its spans. */
function openLanes<Result, Argument>(
  createWorker: () => DedicatedWorkerType,
  open: (maximum: number, fresh: () => DedicatedWorkerType) => LaneRequestType<Result, Argument>[],
) {
  const workers = new Set<DedicatedWorkerType>();
  const fresh = () => {
    const worker = createWorker();
    if (workers.has(worker)) throw new TypeError("Each shared LZ4 block slot needs a distinct Worker.");
    workers.add(worker);
    return worker;
  };
  let lanes: LaneRequestType<Result, Argument>[] | undefined;
  let retirement: Promise<void> | undefined;
  return {
    async step(slot: number, input: Uint8Array, length: number, maximum: number, argument?: Argument) {
      if (retirement) throw new TypeError("The shared LZ4 block pool is closed.");
      lanes ??= open(maximum, fresh);
      return await lanes[slot]!.step(input, length, false, argument);
    },
    close(reason?: unknown) {
      return retirement ??= Promise.resolve().then(async () => {
        const owned = lanes;
        lanes = undefined;
        // Abort every lane before waiting for termination.
        const retired = await Promise.allSettled(owned?.map((lane) => lane.close(reason)) ?? []);
        workers.clear();
        await close([], retired.flatMap((entry) => entry.status === "rejected" ? [entry.reason] : []));
      });
    },
  };
}

function openDecoder(
  module: WebAssembly.Module,
  createWorker: () => DedicatedWorkerType,
  capacity: number,
  timeout: number,
  sequenceMaximum?: number,
  profile: "modern" | "legacy" | "mixed" = "modern",
): Lz4BlockPoolType {
  const lanes = openLanes(createWorker, (maximum, fresh) => {
    const arena = createSharedArena(module, operation);
    const size = sequenceMaximum ?? maximum;
    const inputSize = profile === "modern" ? size : LZ4_LEGACY_PACKED_MAXIMUM;
    const layout: DecodeLaneType[] = Array.from({ length: capacity }, () => ({
      ...createStreamLane(arena, inputSize, size, 0),
      ...(profile === "legacy" ? {} : { history: arena.allocate(historyPrefix + historyBytes, 4) }),
    }));
    return layout.map((lane) => {
      const buffer = sharedBuffer(arena.memory);
      const history = lane.history === undefined
        ? undefined
        : new Uint8Array(buffer, lane.history + historyPrefix, historyBytes);
      const extent = lane.history === undefined ? undefined : new DataView(buffer, lane.history, historyPrefix);
      let active: Uint8Array<ArrayBuffer> | undefined;
      extent?.setUint32(0, 0, true);
      const stream = openSharedStream(
        kind,
        "shared LZ4 block",
        fresh,
        timeout,
        () => lane,
        0,
        (status, _, copy, _input, decoded) => {
          if (status <= LZ4_STATUS_BASE - 1) throw blockError(LZ4_STATUS_BASE - status);
          if (status !== 0) throw new TypeError("The shared Wasm LZ4 block decoder rejected its span.");
          return copy(decoded);
        },
      );
      return {
        close: stream.close,
        step(bytes: Uint8Array, capacity: number, final: boolean, previous?: Uint8Array<ArrayBuffer>) {
          // The preceding reply has already been copied. Refresh the lane's preset only when changing members.
          if (previous !== active) {
            if (previous?.length) {
              if (!history) throw new TypeError("Legacy LZ4 blocks cannot carry a preset.");
              history.set(previous);
            }
            extent?.setUint32(0, previous?.length ?? 0, true);
            active = previous;
          }
          // The stream publishes the ready flag after both input and preset are written.
          return stream.step(bytes, capacity, final);
        },
      };
    });
  });
  return { capacity, decode: lanes.step, close: lanes.close };
}

/**
 * Decode independent LZ4 blocks in one shared memory and emit verified blocks in frame order.
 * Linked frames stay in the portable reader. Stored blocks never need Worker execution.
 */
export function createSharedParallelLz4Decoder(
  source: ReadableStream<Uint8Array>,
  { module, createWorker, workers = 2, replyTimeoutMs = 30_000, ...options }: SharedParallelLz4OptionsType,
): Lz4DecoderType {
  admitLz4Workers(workers, replyTimeoutMs);
  return decodeLz4(source, options, undefined, openDecoder(module, createWorker, workers, replyTimeoutMs));
}

/** Decode independent legacy blocks in lanes of one imported Wasm memory. */
export interface SharedParallelLegacyLz4OptionsType extends Omit<ParallelLegacyLz4OptionsType, "native" | "transport"> {
  /** Compiled kernel that imports shared Wasm memory. Compile it before creating the lanes. */
  readonly module: WebAssembly.Module;
}

/** Decode independent legacy blocks in shared Wasm lanes and emit them in source order. */
export function createSharedParallelLegacyLz4Decoder(
  source: ReadableStream<Uint8Array>,
  { module, createWorker, workers = 2, replyTimeoutMs = 30_000, ...options }: SharedParallelLegacyLz4OptionsType,
): Lz4DecoderType {
  admitLz4Workers(workers, replyTimeoutMs);
  const pool = openDecoder(
    module,
    createWorker,
    workers,
    replyTimeoutMs,
    options.maxBlockBytes ?? LZ4_LEGACY_BLOCK_BYTES,
    "legacy",
  );
  return decodeLz4(source, options, undefined, pool, undefined, true);
}

/**
 * Decode modern, skippable and optionally legacy members under one aggregate budget.
 * Independent compressed blocks reuse one arena sized once for the admitted profiles.
 * Linked and stored blocks use the portable reader.
 */
export function createSharedParallelLz4SequenceDecoder(
  source: ReadableStream<Uint8Array>,
  {
    module,
    createWorker,
    workers = 2,
    replyTimeoutMs = 30_000,
    maxFrames,
    allowLegacy = false,
    maxBlockBytes = allowLegacy ? LZ4_LEGACY_BLOCK_BYTES : LZ4_BLOCK_MAXIMUM,
    ...options
  }: SharedParallelLz4SequenceOptionsType,
): Lz4SequenceDecoderType {
  admitLz4Workers(workers, replyTimeoutMs);
  return decodeLz4(
    source,
    { ...options, maxBlockBytes },
    undefined,
    openDecoder(module, createWorker, workers, replyTimeoutMs, maxBlockBytes, allowLegacy ? "mixed" : "modern"),
    { maxFrames, allowLegacy },
  );
}

const encodeKind = "lz4-shared-write-block";
const encodeOperation = "opfs_lz4_encode_span";
const encodeLegacyOperation = "opfs_lz4_legacy_encode_span";
const encodeDictionaryOperation = "opfs_lz4_encode_dictionary_span";
const scratchBytes = 65536; // MATCH_SLOTS u32 positions in Rust. The ABI validates this byte count.
const receiptBytes = Uint32Array.BYTES_PER_ELEMENT;

interface EncodeLaneType extends SharedStreamLaneType {
  readonly scratch: number;
  readonly legacy?: true;
  readonly preset?: { readonly address: number; readonly bytes: number };
  /** A u32 extent followed by this lane's mutable linked history. */
  readonly linkedHistory?: number;
}

type Encode = (
  input: number,
  length: number,
  output: number,
  capacity: number,
  scratch: number,
  bytes: number,
  preset?: number,
  presetBytes?: number,
) => number;

/** Run independent LZ4 match search directly over one lane of imported Wasm memory. */
export function serveSharedLz4EncodeWorker(scope: WorkerMessageScope): () => void {
  return serveSharedStream<EncodeLaneType>(scope, encodeKind, (lane) => {
    const selected = lane.legacy
      ? encodeLegacyOperation
      : lane.preset || lane.linkedHistory !== undefined
      ? encodeDictionaryOperation
      : encodeOperation;
    const encode = openSharedLane(lane, selected)[selected] as Encode;
    const buffer = sharedBuffer(lane.memory);
    const receipt = new DataView(buffer, lane.receipt, receiptBytes);
    const extent = lane.linkedHistory === undefined
      ? undefined
      : new DataView(buffer, lane.linkedHistory, historyPrefix);
    return {
      step({ length, capacity }) {
        const linkedLength = extent?.getUint32(0, true);
        if (linkedLength !== undefined && linkedLength > historyBytes) {
          throw new TypeError("Invalid shared Wasm LZ4 encoder history extent.");
        }
        const previous = lane.linkedHistory === undefined ? lane.preset?.address : lane.linkedHistory + historyPrefix;
        const written = previous === undefined
          ? encode(lane.input, length, lane.output, capacity, lane.scratch, scratchBytes)
          : encode(
            lane.input,
            length,
            lane.output,
            capacity,
            lane.scratch,
            scratchBytes,
            previous,
            linkedLength ?? lane.preset!.bytes,
          );
        if (written < 0) return written;
        receipt.setUint32(0, written, true);
        // Status zero keeps the sequential lane open. The receipt carries the compressed extent.
        return 0;
      },
      close() {},
    };
  });
}

function openEncoder(
  module: WebAssembly.Module,
  createWorker: () => DedicatedWorkerType,
  capacity: number,
  timeout: number,
  linked: boolean,
  legacy = false,
): Lz4WritePoolType {
  let history: Uint8Array | undefined;
  const lanes = openLanes(createWorker, (maximum, fresh) => {
    const arena = createSharedArena(
      module,
      legacy ? encodeLegacyOperation : linked || history ? encodeDictionaryOperation : encodeOperation,
    );
    // Every lane reads one immutable preset in the arena for the lifetime of the frame.
    const preset = history ? { address: arena.allocate(history.length, 16), bytes: history.length } : undefined;
    const layout: EncodeLaneType[] = Array.from({ length: capacity }, () => ({
      ...createStreamLane(arena, maximum, maximum, receiptBytes),
      scratch: arena.allocate(scratchBytes, Uint32Array.BYTES_PER_ELEMENT),
      ...(legacy ? { legacy: true as const } : {}),
      ...(preset ? { preset } : {}),
      ...(linked ? { linkedHistory: arena.allocate(historyPrefix + historyBytes, 4) } : {}),
    }));
    const buffer = sharedBuffer(arena.memory);
    if (preset) new Uint8Array(buffer, preset.address, preset.bytes).set(history!);
    return layout.map((lane) => {
      // Initialize both regions before Rust borrows them. All allocation finishes before the first job.
      new Uint8Array(buffer, lane.output, maximum).fill(0);
      new Uint8Array(buffer, lane.scratch, scratchBytes).fill(0);
      const stream = openSharedStream(
        encodeKind,
        "shared LZ4 encode block",
        fresh,
        timeout,
        () => lane,
        receiptBytes,
        (status, receipt, copy, length): Uint8Array<ArrayBuffer> | undefined => {
          if (status !== 0) throw new TypeError("The shared Wasm LZ4 block encoder rejected its span.");
          const written = new DataView(receipt.buffer, receipt.byteOffset, receipt.byteLength).getUint32(0, true);
          if (written >= length) throw new TypeError("Invalid shared Wasm LZ4 block extent.");
          return written ? copy(written) : undefined;
        },
      );
      return {
        close: stream.close,
        step(bytes: Uint8Array, capacity: number, final: boolean, previous?: Uint8Array<ArrayBuffer>) {
          const address = lane.linkedHistory;
          if (address !== undefined) {
            if (!previous || previous.length > historyBytes) throw new TypeError("Invalid linked LZ4 history.");
            new Uint8Array(buffer, address + historyPrefix, previous.length).set(previous);
            new DataView(buffer, address, historyPrefix).setUint32(0, previous.length, true);
          }
          // The ready flag publishes both the plaintext input and its history.
          return stream.step(bytes, capacity, final);
        },
      };
    });
  });
  return {
    capacity,
    supportsDictionary: true,
    supportsLinked: true,
    async encode(slot, input, maximum, dictionary): Promise<Lz4WriteBlockType> {
      if (!linked) history ??= dictionary;
      const output = await lanes.step(slot, input, input.length, maximum, linked ? dictionary : undefined);
      // When the candidate does not fit, the frame writer still owns the original plaintext.
      return output ? { bytes: output, stored: false } : { bytes: input, stored: true };
    },
    close: lanes.close,
  };
}

/** A dedicated Worker factory and the shared scalar or SIMD Wasm module it will use. */
export interface SharedParallelLz4EncoderOptionsType extends Omit<ParallelLz4EncoderOptionsType, "transport"> {
  /** Compiled kernel that imports shared Wasm memory. Compile it before creating the lanes. */
  readonly module: WebAssembly.Module;
}

/**
 * Write one modern LZ4 frame using disjoint spans in one shared Wasm memory.
 * The caller admits input and emits frame packets in order. Workers reuse their match scratch until retirement.
 */
export function createSharedParallelLz4Encoder(
  source: ReadableStream<Uint8Array>,
  { module, createWorker, workers = 2, replyTimeoutMs = 30_000, ...options }: SharedParallelLz4EncoderOptionsType,
): Lz4EncoderType {
  admitLz4Workers(workers, replyTimeoutMs);
  const pool = options.strategy !== "stored"
    ? openEncoder(module, createWorker, workers, replyTimeoutMs, options.blockMode === "linked")
    : undefined;
  return writeLz4(source, { ...options, encoderBackend: "portable" }, pool);
}

/** Write independent legacy blocks in lanes of one imported Wasm memory. */
export interface SharedParallelLegacyLz4EncoderOptionsType
  extends Omit<ParallelLegacyLz4EncoderOptionsType, "transport"> {
  /** Compiled kernel that imports shared Wasm memory. Compile it before creating the lanes. */
  readonly module: WebAssembly.Module;
}

/** Encode independent legacy blocks in shared Wasm lanes and emit them in source order. */
export function createSharedParallelLegacyLz4Encoder(
  source: ReadableStream<Uint8Array>,
  { module, createWorker, workers = 2, replyTimeoutMs = 30_000, ...options }: SharedParallelLegacyLz4EncoderOptionsType,
): Lz4EncoderType {
  admitLz4Workers(workers, replyTimeoutMs);
  const pool = openEncoder(module, createWorker, workers, replyTimeoutMs, false, true);
  return writeLz4(source, { ...options, encoderBackend: "portable" }, pool, true);
}
