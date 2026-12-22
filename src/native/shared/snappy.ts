/** Verify independent Snappy chunks in disjoint Worker lanes of one imported Wasm memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { scanSnappy, snappyChunkBytes, type SnappyFrameOptionsType } from "../../archive/snappy/frame.ts";
import {
  checkSnappyWorkerPacket,
  type SnappyWorkerOptionsType,
  writeOrderedSnappy,
} from "../../archive/snappy/ordered.ts";
import { close } from "../../close.ts";
import { raceAbort } from "../../cancellation.ts";
import type { ByteSource } from "../../source.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import { checkSnappyChunk, checkSnappyWrite } from "../snappy.ts";
import { createSharedArena, openSharedLane } from "./arena.ts";
import { createStreamLane, openSharedStream, serveSharedStream } from "./stream.ts";

export type { DedicatedWorkerType, WorkerMessageScope } from "../../worker/request.ts";
export type { SnappyWorkerOptionsType } from "../../archive/snappy/ordered.ts";

export type { SnappyFrameOptionsType } from "../../archive/snappy/frame.ts";

const kind = "snappy-shared-chunk";
const operation = "opfs_snappy_chunk";
// A literal can use a tag, four length bytes and one input byte for one decoded byte.
// Copies cost at most five bytes per decoded byte. Reserve the checksum and five-byte preamble too.
const bodyMaximum = 6 * snappyChunkBytes + 9;

/** Framed Snappy limits and Worker policy for the shared-memory kernel. */
export interface SharedSnappyOptionsType extends SnappyFrameOptionsType {
  /** Compiled scalar or SIMD artifact that imports shared memory. */
  readonly module: WebAssembly.Module;
  /** Return a fresh, trusted dedicated Worker running the Snappy chunk service. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Up to four concurrent chunks. Defaults to two. */
  readonly workers?: number;
  /** Time to wait for each Worker reply. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

type ChunkCall = (kind: number, input: number, size: number, output: number, length: number) => number;

/** Serve successive Snappy chunks in one initialized lane. The range reader owns the frame. */
export function serveSharedSnappyWorker(scope: WorkerMessageScope): () => void {
  return serveSharedStream(scope, kind, (lane) => {
    const decode = openSharedLane(lane, operation)[operation] as ChunkCall;
    return {
      step({ length, capacity, grant }) {
        if (grant !== 0 && grant !== 1) throw new TypeError("Invalid shared Snappy chunk type.");
        return decode(grant, lane.input, length, lane.output, capacity);
      },
      close() {},
    };
  });
}

/**
 * Yield verified chunks in frame order, even when Worker replies finish out of order.
 * Each Worker has a private stack, TLS and request span within one shared Wasm memory.
 * The caller retains the source. Cancel with a signal to interrupt an active read.
 */
export async function* readSharedSnappy(
  source: ByteSource,
  { module, createWorker, workers = 2, replyTimeoutMs = 30_000, signal, ...options }: SharedSnappyOptionsType,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Shared Snappy requires one to four Workers.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid shared Snappy Worker reply timeout.");
  }
  signal?.throwIfAborted();
  const lifetime = new AbortController();
  const frames = scanSnappy(source, { ...options, signal: lifetime.signal }, bodyMaximum);
  const active = new Set<DedicatedWorkerType>();
  let lanes: ReturnType<typeof openLanes> | undefined;
  let retirement: Promise<void> | undefined;
  let scan: Promise<void> = Promise.resolve();
  let ended = false;
  let next = 0;
  const pending: Promise<Uint8Array<ArrayBuffer> | undefined>[] = [];

  /** Reserve all spans before starting any Worker so the owner never allocates among active lanes. */
  function openLanes() {
    const arena = createSharedArena(module, operation);
    const layout = Array.from({ length: workers }, () => createStreamLane(arena, bodyMaximum, snappyChunkBytes, 0));
    return layout.map((lane) =>
      openSharedStream(
        kind,
        "shared Snappy",
        () => {
          const worker = createWorker();
          if (active.has(worker)) throw new TypeError("Each shared Snappy slot needs a distinct Worker.");
          active.add(worker);
          return worker;
        },
        replyTimeoutMs,
        () => lane,
        0,
        (status, _, copy, _length, capacity) => {
          checkSnappyChunk(status);
          return copy(capacity);
        },
      )
    );
  }

  function retire(reason?: unknown): Promise<void> {
    lifetime.abort(reason);
    return retirement ??= Promise.resolve().then(async () => {
      // The source is borrowed and can ignore its signal. Observe late completion without delaying Worker retirement.
      void frames.return(undefined).catch(() => {});
      const settled = await Promise.allSettled(lanes?.map((lane) => lane.close(reason)) ?? []);
      lanes = undefined;
      active.clear();
      await close([], settled.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
    });
  }

  function abort() {
    void retire(signal?.reason).catch(() => {});
  }

  signal?.addEventListener("abort", abort, { once: true });
  let primary: unknown[] = [];
  try {
    while (!ended || pending.length > 0) {
      while (!ended && pending.length < workers) {
        const slot = next++ % workers;
        // Order budget charges and source requests. A pending source read does not block a previous Worker reply.
        const read = scan.then(async () => {
          if (ended) return;
          lifetime.signal.throwIfAborted();
          const frame = await frames.next();
          if (frame.done) {
            ended = true;
            return;
          }
          return frame.value;
        });
        scan = read.then(() => {}, () => {
          ended = true;
        });
        const decode = read.then((chunk) => {
          lifetime.signal.throwIfAborted();
          if (!chunk) return;
          lanes ??= openLanes();
          return lanes[slot]!.step(chunk.body, chunk.size, false, chunk.kind);
        });
        // A later slot can fail before its turn to publish.
        void decode.catch(() => {});
        pending.push(decode);
      }
      const bytes = await raceAbort(pending.shift()!, lifetime.signal);
      lifetime.signal.throwIfAborted();
      if (!bytes) break;
      yield bytes;
    }
  } catch (reason) {
    primary = [reason];
  } finally {
    signal?.removeEventListener("abort", abort);
    await close([() => retire(primary[0])], primary);
  }
}

const writeKind = "snappy-shared-write-packet";
const writeOperation = "opfs_snappy_write_chunk";

/** A dedicated shared-Wasm writer uses this module to create one arena per frame. */
export interface SharedSnappyWriteOptionsType extends SnappyWorkerOptionsType {
  /** Compiled scalar or SIMD artifact that imports its linear memory. */
  readonly module: WebAssembly.Module;
}

/** Serve one write slot inside a shared Wasm arena. */
export function serveSharedSnappyWriteWorker(scope: WorkerMessageScope): () => void {
  return serveSharedStream(scope, writeKind, (lane) => {
    const write = openSharedLane(lane, writeOperation)[writeOperation] as ChunkCall;
    return {
      step({ length, capacity, grant }) {
        if ((grant !== 0 && grant !== 1) || length === 0 || capacity !== length + 8) {
          throw new TypeError("Invalid shared Snappy write span.");
        }
        return write(grant, lane.input, length, lane.output, capacity);
      },
      close() {},
    };
  });
}

/** Yield framed packets in source order with isolated Worker spans in one shared Wasm memory. */
export function writeSharedSnappy(
  source: ByteSource,
  { module, ...options }: SharedSnappyWriteOptionsType,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  return writeOrderedSnappy(source, options, (create, workers, strategy, timeout) => {
    const arena = createSharedArena(module, writeOperation);
    const layout = Array.from(
      { length: workers },
      () => createStreamLane(arena, snappyChunkBytes, snappyChunkBytes + 8, 0),
    );
    return layout.map((lane) => {
      const stream = openSharedStream(
        writeKind,
        "shared Snappy writer",
        create,
        timeout,
        () => lane,
        0,
        (status, _, copy, length, capacity) => {
          checkSnappyWrite(status, capacity);
          return checkSnappyWorkerPacket(copy(status), length, strategy);
        },
      );
      return {
        step: (bytes) => stream.step(bytes, bytes.length + 8, false, strategy === "fast" ? 0 : 1),
        close: stream.close,
      };
    });
  });
}
