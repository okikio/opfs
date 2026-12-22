/** Own input order, output budgets, and the lifetime of Lzip writer lanes. @module */
import { raceAbort } from "../../cancellation.ts";
import { close } from "../../close.ts";
import { FormatError } from "../../format/error.ts";
import { lzipMinimumBytes, lzipWriteCapacity } from "../../native/lzip.ts";
import type { ByteSource } from "../../source.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import { type LzipWriteOptionsType, openLzipWrite } from "./write.ts";

/** Shared policy for dedicated Workers that each encode one complete member at a time. */
export interface LzipWorkerOptionsType extends Omit<LzipWriteOptionsType, "native"> {
  /** Return a fresh trusted dedicated Worker. The iterator owns its retirement. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Number of concurrent members, from one to four. Defaults to two. */
  readonly workers?: number;
  /** Per-request reply deadline including startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

interface WrittenType {
  readonly length: number;
  /** Take the owned bytes before reusing the lane. */
  take(): Uint8Array<ArrayBuffer>;
}

interface LaneType {
  /** Copy or transfer the borrowed input before returning the reply promise. */
  step(input: Uint8Array, capacity: number): Promise<WrittenType>;
  close(reason?: unknown): void | Promise<void>;
}

interface LanesOptionsType {
  readonly width: number;
  readonly maxInput: number;
  readonly maxOutput: number;
  readonly timeout: number;
  readonly signal: AbortSignal;
  readonly create: () => DedicatedWorkerType;
}

/** Bound in-flight jobs and publish their results in source order. */
export async function* writeOrderedLzip(
  source: ByteSource,
  { createWorker, workers = 2, replyTimeoutMs = 30_000, memberBytes: requestedBytes, signal, ...limits }:
    LzipWorkerOptionsType,
  openLanes: (options: LanesOptionsType) => LaneType[],
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  if (typeof createWorker !== "function") throw new TypeError("Lzip writing requires a Worker factory.");
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Lzip writing requires one to four Workers.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid Lzip Worker reply timeout.");
  }
  signal?.throwIfAborted();
  const lifetime = new AbortController();
  const { budget, size, count, memberBytes } = openLzipWrite(source, requestedBytes, limits, lifetime.signal);
  const width = Math.min(workers, count);
  const maxInput = Math.min(size, memberBytes);
  const maxOutput = lzipWriteCapacity(maxInput, budget.limits.maxOutputBytes);
  if (maxOutput < lzipMinimumBytes) throw new FormatError("budget-exceeded", "Lzip member exceeds the output limit.");
  const owned = new Set<DedicatedWorkerType>();
  const lanes = openLanes({
    width,
    maxInput,
    maxOutput,
    timeout: replyTimeoutMs,
    signal: lifetime.signal,
    create() {
      const worker = createWorker();
      if (owned.has(worker)) throw new TypeError("Each Lzip writer lane needs a distinct Worker.");
      owned.add(worker);
      return worker;
    },
  });
  const pending: Promise<WrittenType>[] = [];

  let retirement: Promise<void> | undefined;
  function retire(reason?: unknown): Promise<void> {
    lifetime.abort(reason);
    pending.length = 0;
    return retirement ??= Promise.allSettled(lanes.map((lane) => Promise.resolve().then(() => lane.close(reason))))
      .then(async (results) => {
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
        // A range source may reuse its returned view. Finish lending this
        // input to the lane before requesting the next range.
        const launched = ordered.then(async () => {
          lifetime.signal.throwIfAborted();
          const remaining = budget.limits.maxOutputBytes - budget.inspect().outputBytes;
          if (remaining < lzipMinimumBytes) {
            throw new FormatError("budget-exceeded", "Lzip member exceeds the output limit.");
          }
          budget.decoded(length);
          const input = await budget.read(offset, length);
          lifetime.signal.throwIfAborted();
          return { member: lanes[slot]!.step(input, lzipWriteCapacity(length, remaining)) };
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
      yield member.take();
    }
    lifetime.signal.throwIfAborted();
  } catch (reason) {
    primary = [reason];
  } finally {
    signal?.removeEventListener("abort", abort);
    await close([() => retire(primary[0])], primary);
  }
}
