/** Decode one bounded LZ4 frame in a dedicated Worker with imported Wasm memory. @module */
import { decodeLz4 } from "../../codec/lz4/stream.ts";
import type { Lz4DecoderType, Lz4OptionsType } from "../../codec/lz4/types.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import { admitLz4Frame, admitLz4FrameStep, admitLz4Grant, lz4FrameOffer, lz4FrameOfferBytes } from "../lz4.ts";
import { createSharedArena, openSharedLane } from "./arena.ts";
import {
  createStreamLane,
  openSharedStream,
  serveSharedStream,
  type SharedStreamLaneType,
  type SharedStreamScopeType,
} from "./stream.ts";

const operation = "opfs_lz4_frame_offer";
const kind = "lz4-read";

export interface SharedLz4OptionsType extends Omit<Lz4OptionsType, "native" | "frameBackend"> {
  /** A scalar or SIMD Wasm module compiled from an artifact that imports shared memory. */
  readonly module: WebAssembly.Module;
  /** A fresh, trusted dedicated Worker running the LZ4 service. The stream owns its termination. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Maximum time for one reply, including first-lane startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

interface LaneType extends SharedStreamLaneType {
  readonly limits: ReturnType<typeof admitLz4Frame>;
}

interface ExportsType {
  opfs_lz4_frame_open(...limits: LaneType["limits"]): number;
  opfs_lz4_frame_offer(
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    grant: number,
    receipt: number,
  ): number;
  opfs_close(handle: number): number;
}

/** Serve one frame. A distinct arena owns the lane's stack, TLS, history and output. */
export function serveSharedLz4Worker(scope: SharedStreamScopeType): () => void {
  return serveSharedStream(scope, kind, (lane: LaneType) => {
    const wasm = openSharedLane(lane, operation) as unknown as ExportsType;
    const handle = wasm.opfs_lz4_frame_open(...lane.limits);
    if (!handle) throw new TypeError("The shared Wasm decoder could not open an LZ4 frame.");
    return {
      step({ length, capacity, final, grant }) {
        return wasm.opfs_lz4_frame_offer(
          handle,
          lane.input,
          length,
          lane.output,
          capacity,
          Number(final),
          admitLz4Grant(grant),
          lane.receipt,
        );
      },
      close() {
        if (wasm.opfs_close(handle) !== 0) {
          throw new TypeError("The shared Wasm decoder could not close its LZ4 frame.");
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
  const { module, createWorker, replyTimeoutMs = 30_000, ...decodeOptions } = options;
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid shared LZ4 Worker reply timeout.");
  }
  return decodeLz4(source, decodeOptions, (limits, capacity) => {
    const counts = admitLz4Frame(limits);
    const session = openSharedStream(
      kind,
      "shared LZ4",
      createWorker,
      replyTimeoutMs,
      () => ({
        ...createStreamLane(createSharedArena(module, operation), capacity.input, capacity.output, lz4FrameOfferBytes),
        limits: counts,
      }),
      lz4FrameOfferBytes,
      (code, receipt, copy, length, output) => lz4FrameOffer(code, receipt, length, output, copy),
    );
    return {
      offer: (input, output, final, grant) =>
        session.step(admitLz4FrameStep(input, output, final), output, final, grant),
      close: session.close,
    };
  });
}
