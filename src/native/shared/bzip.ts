/** Whole-member BZip2 sessions in one dedicated Worker and imported Wasm memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { type BzipDecoderType, type BzipOptionsType, createBzipDecoder } from "../../codec/bzip/mod.ts";
import type { ByteSource } from "../../source.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import {
  admitBzipStep,
  bzipReceiptBytes,
  bzipStreamStep,
  type CreateBzipStreamSession,
  packBzipLimits,
} from "../bzip.ts";
import { createSharedArena, openSharedLane, sharedBuffer } from "./arena.ts";
import { createStreamLane, openSharedStream, serveSharedStream, type SharedStreamLaneType } from "./stream.ts";

export type { DedicatedWorkerType, WorkerMessageScope } from "../../worker/request.ts";

const kind = "bzip-stream";
const operation = "opfs_bzip_stream_step";

interface LaneType extends SharedStreamLaneType {
  readonly limits: number;
}

/** The Worker owns the Rust cursor until the caller retires the stream. */
export function serveSharedBzipWorker(scope: WorkerMessageScope): () => void {
  return serveSharedStream(scope, kind, (lane: LaneType) => {
    const wasm = openSharedLane(lane, operation) as unknown as {
      opfs_bzip_stream_open(source: number): number;
      opfs_bzip_stream_step(
        handle: number,
        source: number,
        length: number,
        destination: number,
        capacity: number,
        final: number,
        receipt: number,
      ): number;
      opfs_close(handle: number): number;
    };
    const handle = wasm.opfs_bzip_stream_open(lane.limits);
    return {
      step({ length, capacity, final }) {
        if (!handle) return -10;
        return wasm.opfs_bzip_stream_step(
          handle,
          lane.input,
          length,
          lane.output,
          capacity,
          Number(final),
          lane.receipt,
        );
      },
      close() {
        if (handle && wasm.opfs_close(handle) !== 0) {
          throw new TypeError("The shared Wasm BZip2 reader could not close.");
        }
      },
    };
  });
}

/** Shared Wasm module and a factory that returns a dedicated endpoint per reader. */
export interface SharedBzipOptionsType
  extends Omit<BzipOptionsType, "native" | "streamBackend" | "verificationWorker"> {
  /** Compiled kernel that imports shared Wasm memory. Compile it before creating the lanes. */
  readonly module: WebAssembly.Module;
  /** Factory for a fresh, trusted dedicated Worker. The operation terminates it. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Maximum time to receive a reply from the Worker, including startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

/** Decode exact source ranges with a Rust cursor in one imported-memory Worker. */
export function createSharedBzipDecoder(
  source: ByteSource,
  { module, createWorker, replyTimeoutMs = 30_000, ...options }: SharedBzipOptionsType,
): BzipDecoderType {
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid shared BZip2 Worker reply timeout.");
  }
  const createBzipStreamSession: CreateBzipStreamSession = (limits) => {
    const record = packBzipLimits(limits);
    const session = openSharedStream<LaneType, ReturnType<typeof bzipStreamStep>>(
      kind,
      "shared BZip2",
      createWorker,
      replyTimeoutMs,
      () => {
        const arena = createSharedArena(module, operation);
        const input = Math.min(options.inputChunkBytes ?? 65536, 4096);
        const address = arena.allocate(record.length, 8);
        new Uint8Array(sharedBuffer(arena.memory), address, record.length).set(record);
        return { ...createStreamLane(arena, input, limits.outputChunkBytes, bzipReceiptBytes), limits: address };
      },
      bzipReceiptBytes,
      (code, receipt, copy, length, capacity, final) => bzipStreamStep(code, receipt, length, capacity, final, copy),
    );
    return {
      step: (input, capacity, final) => session.step(admitBzipStep(input, capacity, final), capacity, final),
      close: session.close,
      [Symbol.dispose]() {
        void session.close().catch(() => {});
      },
    };
  };
  return createBzipDecoder(source, {
    ...options,
    streamBackend: "native",
    native: { backend: "wasm", createBzipStreamSession },
  });
}
