/** Decode bounded LZ4 frames and sequences in a dedicated Worker with imported Wasm memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { LZ4_LEGACY_BLOCK_BYTES } from "../../codec/lz4/block.ts";
import { decodeLz4, type OpenLz4StreamType } from "../../codec/lz4/stream.ts";
import type {
  Lz4DecoderType,
  Lz4LegacyOptionsType,
  Lz4OptionsType,
  Lz4SequenceDecoderType,
  Lz4SequenceOptionsType,
} from "../../codec/lz4/types.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import {
  admitLz4Frame,
  admitLz4FrameStep,
  admitLz4Grant,
  admitLz4Sequence,
  checkLz4Status,
  lz4DictionarySuffix,
  lz4FrameOffer,
  lz4FrameOfferBytes,
  type Lz4FrameOfferType,
  lz4MixedSequenceOfferBytes,
  lz4SequenceOffer,
  lz4SequenceOfferBytes,
  type Lz4SequenceOfferType,
} from "../lz4.ts";
import { createSharedArena, openSharedLane } from "./arena.ts";
import { createStreamLane, openSharedStream, serveSharedStream, type SharedStreamLaneType } from "./stream.ts";

export type { WorkerMessageScope } from "../../worker/request.ts";

const frameOperation = "opfs_lz4_frame_offer";
const sequenceOperation = "opfs_lz4_sequence_offer";
const mixedSequenceOperation = "opfs_lz4_mixed_sequence_offer";
const kind = "lz4-read";
const empty = new Uint8Array();

/** A trusted Worker and compiled imported-memory kernel for the LZ4 session. */
export interface SharedLz4WorkerOptionsType {
  /** A scalar or SIMD Wasm module compiled from an artifact that imports shared memory. */
  readonly module: WebAssembly.Module;
  /** A fresh, trusted dedicated Worker running the LZ4 service. The stream owns its termination. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Maximum time for one reply, including first-lane startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

/** Modern frame decoder limits and the shared Wasm session that owns its lane. */
export interface SharedLz4OptionsType
  extends Omit<Lz4OptionsType, "native" | "frameBackend">, SharedLz4WorkerOptionsType {}

/** One legacy reader whose Rust state lives in a dedicated Worker with shared Wasm memory. */
export interface SharedLegacyLz4OptionsType
  extends Omit<Lz4LegacyOptionsType, "native" | "frameBackend">, SharedLz4WorkerOptionsType {}

/** Sequence limits and the shared Wasm session that consumes concatenated frames. */
export interface SharedLz4SequenceOptionsType
  extends Omit<Lz4SequenceOptionsType, "native" | "sequenceBackend">, SharedLz4WorkerOptionsType {}

type ProfileType =
  | { readonly sequence?: false; readonly legacy?: true; readonly limits: ReturnType<typeof admitLz4Frame> }
  | {
    readonly sequence: true;
    readonly legacy?: never;
    readonly mixed: boolean;
    readonly limits: ReturnType<typeof admitLz4Sequence>;
  };

/** Choose the ABI before allocating a lane with its protocol's receipt size. */
function operationFor(profile: ProfileType) {
  return profile.sequence ? (profile.mixed ? mixedSequenceOperation : sequenceOperation) : frameOperation;
}

type LaneType = SharedStreamLaneType & ProfileType & { readonly dictionaries?: true };

type Offer = (
  handle: number,
  input: number,
  length: number,
  output: number,
  capacity: number,
  final: number,
  grant: number,
  receipt: number,
) => number;

interface ExportsType {
  opfs_lz4_frame_open(...limits: ReturnType<typeof admitLz4Frame>): number;
  opfs_lz4_legacy_frame_open?(...limits: ReturnType<typeof admitLz4Frame>): number;
  opfs_lz4_sequence_open(...limits: ReturnType<typeof admitLz4Sequence>): number;
  opfs_lz4_mixed_sequence_open?(...limits: ReturnType<typeof admitLz4Sequence>): number;
  opfs_lz4_frame_offer: Offer;
  opfs_lz4_sequence_offer: Offer;
  opfs_lz4_mixed_sequence_offer?: Offer;
  opfs_lz4_dictionary?(handle: number, operation: number, source: number, length: number): number;
  opfs_close(handle: number): number;
}

/** Serve one frame or sequence. The lane owns its stack, TLS, history and output until the session ends. */
export function serveSharedLz4Worker(scope: WorkerMessageScope): () => void {
  return serveSharedStream(scope, kind, (lane: LaneType) => {
    const operation = operationFor(lane);
    const wasm = openSharedLane(lane, operation) as unknown as ExportsType;
    const dictionary = wasm.opfs_lz4_dictionary;
    if (lane.dictionaries && !dictionary) throw new TypeError("The shared Wasm decoder has no dictionary protocol.");
    const handle = lane.sequence
      ? (lane.mixed ? wasm.opfs_lz4_mixed_sequence_open?.(...lane.limits) : wasm.opfs_lz4_sequence_open(...lane.limits))
      : lane.legacy
      ? wasm.opfs_lz4_legacy_frame_open?.(...lane.limits)
      : wasm.opfs_lz4_frame_open(...lane.limits);
    if (!handle) throw new TypeError("The shared Wasm decoder could not open an LZ4 reader.");
    if (lane.dictionaries && dictionary!(handle, 0, 0, 0) !== 0) {
      wasm.opfs_close(handle);
      throw new TypeError("The shared Wasm decoder could not enable LZ4 dictionaries.");
    }
    // openSharedLane verifies that the selected step export is callable before opening the state.
    const offer = wasm[operation]!;
    return {
      step({ length, capacity, final, grant }) {
        return offer(
          handle,
          lane.input,
          length,
          lane.output,
          capacity,
          Number(final),
          admitLz4Grant(grant, lane.legacy || (lane.sequence && lane.mixed) ? LZ4_LEGACY_BLOCK_BYTES : undefined),
          lane.receipt,
        );
      },
      ...(lane.dictionaries && dictionary
        ? {
          control(command: number, length: number) {
            if ((command !== 1 && command !== 2) || (command === 1 && length !== 0)) return -2;
            return dictionary(handle, command, lane.input, length);
          },
        }
        : {}),
      close() {
        if (wasm.opfs_close(handle) !== 0) {
          throw new TypeError("The shared Wasm decoder could not close its LZ4 reader.");
        }
      },
    };
  });
}

/**
 * Decode on demand with one dedicated Worker. Returned chunks own their bytes.
 * The caller's ledger admits each block before the Worker expands it.
 */
export function createSharedLz4Decoder(
  source: ReadableStream<Uint8Array>,
  options: SharedLz4OptionsType,
): Lz4DecoderType {
  return decodeLz4(
    source,
    options,
    openReader(
      options,
      (limits) => ({ limits: admitLz4Frame(limits) }),
      lz4FrameOfferBytes,
      lz4FrameOffer,
    ),
  );
}

/** Decode one complete legacy frame on demand in a dedicated shared-memory Wasm Worker. */
export function createSharedLegacyLz4Decoder(
  source: ReadableStream<Uint8Array>,
  options: SharedLegacyLz4OptionsType,
): Lz4DecoderType {
  return decodeLz4(
    source,
    options,
    openReader(
      options,
      (limits) => ({ legacy: true, limits: admitLz4Frame(limits, LZ4_LEGACY_BLOCK_BYTES) }),
      lz4FrameOfferBytes,
      (code, receipt, input, capacity, copy) => lz4FrameOffer(code, receipt, input, capacity, copy, true),
    ),
    undefined,
    undefined,
    true,
  );
}

/** Decode modern, skippable and opt-in legacy members in one dedicated Worker under cumulative limits. */
export function createSharedLz4SequenceDecoder(
  source: ReadableStream<Uint8Array>,
  options: SharedLz4SequenceOptionsType,
): Lz4SequenceDecoderType {
  const mixed = options.allowLegacy === true;
  return decodeLz4(
    source,
    options,
    openReader(
      options,
      (limits) => ({ sequence: true, mixed, limits: admitLz4Sequence(limits) }),
      mixed ? lz4MixedSequenceOfferBytes : lz4SequenceOfferBytes,
      (code, receipt, input, capacity, copy) => lz4SequenceOffer(code, receipt, input, capacity, copy, mixed),
    ),
    undefined,
    { maxFrames: options.maxFrames, allowLegacy: mixed },
  );
}

/** Create a lane lazily and reserve enough input for a full dictionary only when enabled. */
function openReader<Result extends Lz4FrameOfferType | Lz4SequenceOfferType>(
  { module, createWorker, replyTimeoutMs = 30_000 }: SharedLz4WorkerOptionsType,
  profile: (limits: Parameters<OpenLz4StreamType<Result>>[0]) => ProfileType,
  receiptBytes: number,
  parse: (
    code: number,
    receipt: Uint8Array,
    input: number,
    capacity: number,
    copy: (written: number) => Uint8Array,
  ) => Result,
): OpenLz4StreamType<Result> {
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid shared LZ4 Worker reply timeout.");
  }
  return (limits, capacity) => {
    const selected = profile(limits);
    let dictionaries = false;
    const session = openSharedStream<LaneType, Result>(
      kind,
      "shared LZ4",
      createWorker,
      replyTimeoutMs,
      () => {
        const arena = createSharedArena(module, operationFor(selected));
        const input = dictionaries ? 65536 : capacity.input;
        return {
          ...createStreamLane(arena, input, capacity.output, receiptBytes),
          ...selected,
          ...(dictionaries ? { dictionaries: true } : {}),
        };
      },
      receiptBytes,
      (code, receipt, copy, length, output) => parse(code, receipt, length, output, copy),
    );
    return {
      offer: (input, output, final, grant) =>
        session.step(admitLz4FrameStep(input, output, final), output, final, grant),
      ...(!selected.legacy
        ? {
          dictionary: {
            enable() {
              dictionaries = true;
            },
            async provide(bytes) {
              const status = await session.control(
                bytes === undefined ? 1 : 2,
                bytes === undefined ? empty : lz4DictionarySuffix(bytes),
              );
              checkLz4Status(status);
              if (status !== 0) throw new TypeError("Invalid shared LZ4 dictionary reply.");
            },
          },
        }
        : {}),
      close: session.close,
    };
  };
}
