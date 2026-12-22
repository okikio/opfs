/** Write independent Lzip members in disjoint Worker lanes of one Wasm memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { type LzipWorkerOptionsType, writeOrderedLzip } from "../../archive/lzip/order.ts";
import { FormatError } from "../../format/error.ts";
import type { ByteSource } from "../../source.ts";
import { checkLzipWriteStatus, checkLzipWritten, lzipMinimumBytes, lzipWriteCapacity } from "../lzip.ts";
import { createSharedArena, openSharedLane } from "./arena.ts";
import { sharedInitialBytes, sharedMaximumBytes } from "./memory.ts";
import { createStreamLane, openSharedStream, serveSharedStream } from "./stream.ts";

export type { WorkerMessageScope } from "../../worker/request.ts";

const kind = "lzip-shared-write-member";
const operation = "opfs_lzip_write_member";
// The Rust encoder reserves up to 64 KiB of match indices and 16 KiB of
// probability models. Leave the rest for alignment and allocator metadata.
const scratchBytes = 256 << 10;

/** Lzip member partition and Worker policy for the shared-memory encoder. */
export interface SharedLzipWriteOptionsType extends LzipWorkerOptionsType {
  /** Compiled scalar or SIMD artifact that imports shared linear memory. */
  readonly module: WebAssembly.Module;
}

type Write = (input: number, length: number, output: number, capacity: number) => number;

/** Serve successive complete members in one exclusive stack and request span. */
export function serveSharedLzipWriteWorker(scope: WorkerMessageScope): () => void {
  return serveSharedStream(scope, kind, (lane) => {
    const write = openSharedLane(lane, operation)[operation] as Write;
    return {
      step({ length, capacity, final, grant }) {
        if (
          !final || grant !== undefined || capacity < lzipMinimumBytes || capacity > lzipWriteCapacity(length, capacity)
        ) {
          throw new TypeError("Invalid shared Lzip writer span.");
        }
        return write(lane.input, length, lane.output, capacity);
      },
      close() {},
    };
  });
}

/**
 * Yield owned Lzip members in source order while Workers encode ahead in one
 * shared Wasm memory. The output policy covers all published members. Member
 * size and lane count jointly determine whether their worst-case spans fit.
 * The caller retains the source. Close a paused iterator to retire its Workers
 * and discard the arena. To interrupt a pending next() whose source read has
 * stalled, abort the signal.
 */
export function writeSharedLzip(
  source: ByteSource,
  { module, ...options }: SharedLzipWriteOptionsType,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  return writeOrderedLzip(source, options, ({ width, maxInput, maxOutput, timeout, create }) => {
    const arena = createSharedArena(module, operation);
    // In addition to its caller span, a growing Rust Vec can briefly retain
    // its old allocation and its replacement. Reserve all spans before any
    // Worker can allocate in the arena.
    const peak = sharedInitialBytes + width * (arena.laneBytes + scratchBytes + maxInput + 3 * maxOutput);
    if (peak > sharedMaximumBytes) {
      throw new FormatError("budget-exceeded", "Lzip writer spans exceed the shared Wasm memory ceiling.");
    }
    return Array.from({ length: width }, () => {
      const lane = createStreamLane(arena, maxInput, maxOutput, 0);
      const stream = openSharedStream(
        kind,
        "shared Lzip writer",
        create,
        timeout,
        () => lane,
        0,
        (status, _, copy, _length, capacity) => {
          if (status < 0) checkLzipWriteStatus(status);
          checkLzipWritten(status, capacity);
          return { length: status, take: () => copy(status) };
        },
      );
      return {
        step: (bytes, capacity) => stream.step(bytes, capacity, true),
        close: stream.close,
      };
    });
  });
}
