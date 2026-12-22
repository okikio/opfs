/** Decode independent LZ4 blocks in disjoint Wasm lanes that borrow one shared linear memory. @module */
import { close } from "../../close.ts";
import { blockError, LZ4_BLOCK_MAXIMUM } from "../../codec/lz4/block.ts";
import { admitLz4Workers, type ParallelLz4OptionsType } from "../../codec/lz4/parallel.ts";
import { decodeLz4, type Lz4BlockPoolType } from "../../codec/lz4/stream.ts";
import type { Lz4DecoderType, Lz4SequenceDecoderType } from "../../codec/lz4/types.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import { LZ4_STATUS_BASE } from "../types.ts";
import { createSharedArena, openSharedLane } from "./arena.ts";
import { createStreamLane, openSharedStream, serveSharedStream, type SharedStreamScopeType } from "./stream.ts";

const kind = "lz4-shared-block";
const operation = "opfs_lz4_decode";

export interface SharedParallelLz4OptionsType extends Omit<ParallelLz4OptionsType, "native" | "transport"> {
  /** Scalar or SIMD Wasm compiled from an artifact that imports shared memory. */
  readonly module: WebAssembly.Module;
}

/** Reserve fixed Wasm spans for subsequent members up to the configured block limit. */
export interface SharedParallelLz4SequenceOptionsType extends SharedParallelLz4OptionsType {
  /** Total number of modern and skippable members. Defaults to 4096. */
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

/** Serve independent blocks on one dedicated Worker lane. Neither decoding nor the reply allocates in Wasm. */
export function serveSharedLz4BlockWorker(scope: SharedStreamScopeType): () => void {
  return serveSharedStream(scope, kind, (lane) => {
    const decode = openSharedLane(lane, operation)[operation] as Decode;
    return {
      step: ({ length, capacity }) => decode(lane.input, length, 0, 0, lane.output, capacity),
      close() {},
    };
  });
}

function openLanes(
  module: WebAssembly.Module,
  createWorker: () => DedicatedWorkerType,
  capacity: number,
  timeout: number,
  sequenceMaximum?: number,
): Lz4BlockPoolType {
  const workers = new Set<DedicatedWorkerType>();
  const fresh = () => {
    const worker = createWorker();
    if (workers.has(worker)) throw new TypeError("Each shared LZ4 block slot needs a distinct Worker.");
    workers.add(worker);
    return worker;
  };

  /** Allocate every stack, TLS and span before publishing any of the arena to a Worker. */
  function open(maximum: number) {
    const arena = createSharedArena(module, operation);
    const layout = Array.from({ length: capacity }, () => createStreamLane(arena, maximum, maximum, 0));
    return layout.map((lane) =>
      openSharedStream(kind, "shared LZ4 block", fresh, timeout, () => lane, 0, (status, _, copy, _input, decoded) => {
        if (status <= LZ4_STATUS_BASE - 1) throw blockError(LZ4_STATUS_BASE - status);
        if (status !== 0) throw new TypeError("The shared Wasm LZ4 block decoder rejected its span.");
        return copy(decoded);
      })
    );
  }

  let lanes: ReturnType<typeof open> | undefined;
  let retirement: Promise<void> | undefined;
  return {
    capacity,
    async decode(slot, input, length, maximum) {
      if (retirement) throw new TypeError("The shared LZ4 block pool is closed.");
      lanes ??= open(sequenceMaximum ?? maximum);
      return await lanes[slot]!.step(input, length, false);
    },
    close(reason) {
      return retirement ??= Promise.resolve().then(async () => {
        const owned = lanes;
        lanes = undefined;
        // Abort every lane before waiting for termination. Drop the arena as a unit after the Workers stop.
        const retired = await Promise.allSettled(owned?.map((lane) => lane.close(reason)) ?? []);
        workers.clear();
        await close([], retired.flatMap((entry) => entry.status === "rejected" ? [entry.reason] : []));
      });
    },
  };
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
  return decodeLz4(source, options, undefined, openLanes(module, createWorker, workers, replyTimeoutMs));
}

/**
 * Decode modern and skippable members under one aggregate budget. Independent compressed blocks
 * reuse one arena sized once at maxBlockBytes (4 MiB per input and output span by default).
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
    maxBlockBytes = LZ4_BLOCK_MAXIMUM,
    ...options
  }: SharedParallelLz4SequenceOptionsType,
): Lz4SequenceDecoderType {
  admitLz4Workers(workers, replyTimeoutMs);
  return decodeLz4(
    source,
    { ...options, maxBlockBytes },
    undefined,
    openLanes(module, createWorker, workers, replyTimeoutMs, maxBlockBytes),
    { maxFrames },
  );
}
