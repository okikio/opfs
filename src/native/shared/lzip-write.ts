/** Write independent Lzip members in disjoint Worker lanes of one Wasm memory. @module */
import { type LzipWriteOptionsType, openLzipWrite } from "../../archive/lzip-write.ts";
import { raceAbort } from "../../cancellation.ts";
import { close } from "../../close.ts";
import { FormatError } from "../../format/error.ts";
import type { ByteSource } from "../../source.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import { checkLzipWriteStatus, checkLzipWritten, lzipMinimumBytes, lzipWriteCapacity } from "../lzip.ts";
import { createSharedArena, openSharedLane } from "./arena.ts";
import { sharedInitialBytes, sharedMaximumBytes } from "./memory.ts";
import { createStreamLane, openSharedStream, serveSharedStream, type SharedStreamScopeType } from "./stream.ts";

const kind = "lzip-shared-write-member";
const operation = "opfs_lzip_write_member";
// The Rust encoder reserves up to 64 KiB of match indices and 16 KiB of
// probability models. Leave the rest for alignment and allocator metadata.
const scratchBytes = 256 << 10;

export interface SharedLzipWriteOptionsType extends Omit<LzipWriteOptionsType, "native"> {
  /** Compiled scalar or SIMD artifact that imports shared linear memory. */
  readonly module: WebAssembly.Module;
  /** Return a fresh, trusted dedicated Worker serving the Lzip writer. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Number of members to encode concurrently, from one to four. Defaults to two. */
  readonly workers?: number;
  /** Per-request reply deadline including startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

type Write = (input: number, length: number, output: number, capacity: number) => number;

interface WrittenType {
  readonly length: number;
  /** Copy before dispatching another request to this lane. */
  copy(): Uint8Array<ArrayBuffer>;
}

/** Serve successive complete members in one exclusive stack and request span. */
export function serveSharedLzipWriteWorker(scope: SharedStreamScopeType): () => void {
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
export async function* writeSharedLzip(
  source: ByteSource,
  { module, createWorker, workers = 2, replyTimeoutMs = 30_000, memberBytes: requestedBytes, signal, ...limits }:
    SharedLzipWriteOptionsType,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  if (typeof createWorker !== "function") throw new TypeError("Shared Lzip writing requires a Worker factory.");
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Shared Lzip writing requires one to four Workers.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid shared Lzip Worker reply timeout.");
  }
  signal?.throwIfAborted();
  const lifetime = new AbortController();
  const { budget, size, count, memberBytes } = openLzipWrite(source, requestedBytes, limits, lifetime.signal);
  const width = Math.min(workers, count);
  const maxInput = Math.min(size, memberBytes);
  const maxOutput = lzipWriteCapacity(maxInput, budget.limits.maxOutputBytes);
  if (maxOutput < lzipMinimumBytes) throw new FormatError("budget-exceeded", "Lzip member exceeds the output limit.");
  const owned = new Set<DedicatedWorkerType>();

  /** Reserve all caller spans before any Worker can allocate in the arena. */
  function openLanes() {
    const arena = createSharedArena(module, operation);
    // In addition to its caller span, a growing Rust Vec can briefly retain
    // its old allocation and its replacement.
    const peak = sharedInitialBytes + width * (arena.laneBytes + scratchBytes + maxInput + 3 * maxOutput);
    if (peak > sharedMaximumBytes) {
      throw new FormatError("budget-exceeded", "Lzip writer spans exceed the shared Wasm memory ceiling.");
    }
    return Array.from({ length: width }, () => {
      const lane = createStreamLane(arena, maxInput, maxOutput, 0);
      return openSharedStream(
        kind,
        "shared Lzip writer",
        () => {
          const worker = createWorker();
          if (owned.has(worker)) throw new TypeError("Each Lzip writer lane needs a distinct Worker.");
          owned.add(worker);
          return worker;
        },
        replyTimeoutMs,
        () => lane,
        0,
        (status, _, copy, _length, capacity) => {
          if (status < 0) checkLzipWriteStatus(status);
          checkLzipWritten(status, capacity);
          return { length: status, copy: () => copy(status) };
        },
      );
    });
  }

  const lanes = openLanes();
  const pending: Promise<WrittenType>[] = [];

  let retirement: Promise<void> | undefined;
  function retire(reason?: unknown): Promise<void> {
    lifetime.abort(reason);
    pending.length = 0;
    return retirement ??= Promise.allSettled(lanes.map((lane) => lane.close(reason))).then(async (results) => {
      lanes.length = 0;
      owned.clear();
      await close([], results.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
    });
  }
  function abort(): void {
    void retire(signal?.reason).catch(() => {});
  }
  signal?.addEventListener("abort", abort, { once: true });
  let ordered = Promise.resolve();
  let next = 0;
  let primary: unknown[] = [];
  try {
    while (next < count || pending.length > 0) {
      lifetime.signal.throwIfAborted();
      while (next < count && pending.length < width) {
        const slot = next % width;
        const offset = next++ * memberBytes;
        const length = Math.min(memberBytes, size - offset);
        // The next read may reuse the previous source view. Wait only until
        // step has copied it into its lane, leaving the encodes concurrent.
        const launched = ordered.then(async () => {
          lifetime.signal.throwIfAborted();
          const remaining = budget.limits.maxOutputBytes - budget.inspect().outputBytes;
          if (remaining < lzipMinimumBytes) {
            throw new FormatError("budget-exceeded", "Lzip member exceeds the output limit.");
          }
          budget.decoded(length);
          const input = await budget.read(offset, length);
          lifetime.signal.throwIfAborted();
          return { member: lanes[slot]!.step(input, lzipWriteCapacity(length, remaining), true) };
        });
        ordered = launched.then(() => {});
        void ordered.catch(() => {});
        const member = launched.then((result) => result.member);
        void member.catch((reason) => retire(reason).catch(() => {}));
        pending.push(member);
      }
      const member = await raceAbort(pending.shift()!, lifetime.signal);
      lifetime.signal.throwIfAborted();
      budget.output(member.length);
      yield member.copy();
    }
    lifetime.signal.throwIfAborted();
  } catch (reason) {
    primary = [reason];
  } finally {
    signal?.removeEventListener("abort", abort);
    await close([() => retire(primary[0])], primary);
  }
}
