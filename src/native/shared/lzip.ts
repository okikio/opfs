/** Decode independently indexed Lzip members in one imported Wasm memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { openLzip } from "../../archive/lzip/mod.ts";
import { raceAbort } from "../../cancellation.ts";
import { close } from "../../close.ts";
import { createChildLedger, FormatBudget, type FormatLimitsType } from "../../format/budget.ts";
import { FormatError } from "../../format/error.ts";
import type { ByteSource } from "../../source.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import { checkLzipStatus, lzipBufferedBytes } from "../lzip.ts";
import { createSharedArena, openSharedLane } from "./arena.ts";
import { sharedInitialBytes, sharedMaximumBytes } from "./memory.ts";
import { createStreamLane, openSharedStream, serveSharedStream } from "./stream.ts";

export type { DedicatedWorkerType, WorkerMessageScope } from "../../worker/request.ts";

const kind = "lzip-shared-member";
const operation = "opfs_lzip_member";
// The buffered Rust decoder admits an 8 MiB dictionary. Leave a page per live
// lane for its probability models, allocator metadata and span alignment.
const decoderBytes = (8 << 20) + 65536;

/** Bounds one positional Lzip batch, including the reads needed to index the source. */
export interface SharedLzipOptionsType extends FormatLimitsType {
  /** A scalar or SIMD module that imports its linear memory. */
  readonly module: WebAssembly.Module;
  /** Return a fresh, trusted dedicated Worker running the Lzip member service. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Number of active members, from one to four. Defaults to two. */
  readonly workers?: number;
  /** Time to wait for an individual Worker reply. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
  /** Interrupt reads and retire all Workers without closing the borrowed source. */
  readonly signal?: AbortSignal;
}

type Decode = (source: number, sourceBytes: number, output: number, outputBytes: number) => number;

/** Serve sequential complete members in one lane with an exclusive stack and output range. */
export function serveSharedLzipWorker(scope: WorkerMessageScope): () => void {
  return serveSharedStream(scope, kind, (lane) => {
    const decode = openSharedLane(lane, operation)[operation] as Decode;
    return {
      step({ length, capacity, final, grant }) {
        if (length < 36 || !final || grant !== undefined) throw new TypeError("Invalid shared Lzip member span.");
        return decode(lane.input, length, lane.output, capacity);
      },
      close() {},
    };
  });
}

/**
 * Decode selected zero-based members and return owned results in selection order.
 *
 * A stable borrowed source is required. Indexing and payload reads share the
 * caller's source and request budgets. Decoded and returned limits apply to the
 * complete batch, including repeated selections. Workers run bounded complete
 * member decodes and retire before the result settles. A failure rejects the
 * whole batch.
 */
export async function readSharedLzipBatch(
  source: ByteSource,
  indices: readonly number[],
  { module, createWorker, workers = 2, replyTimeoutMs = 30_000, signal, ...limits }: SharedLzipOptionsType,
): Promise<Uint8Array<ArrayBuffer>[]> {
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Shared Lzip requires one to four Workers.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid shared Lzip Worker reply timeout.");
  }
  signal?.throwIfAborted();
  const ledger = createChildLedger(limits);
  const { size, stability } = source;
  const snapshot: ByteSource = {
    size,
    ...(stability === undefined ? {} : { stability }),
    read: source.read.bind(source),
  };
  const lifetime = new AbortController();
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const budget = new FormatBudget(snapshot, { ...limits, ledger }, active);
  if (indices.length > budget.limits.maxRequests) {
    throw new FormatError("budget-exceeded", "Lzip selection exceeds the request limit.");
  }
  const selection = [...indices];
  if (!selection.length) return [];
  const { members } = await raceAbort(openLzip(snapshot, { ...limits, ledger, signal: active }), active);
  const used = ledger.inspect();
  if (selection.length > budget.limits.maxRequests - used.requests) {
    throw new FormatError("budget-exceeded", "Lzip payloads exceed the remaining request limit.");
  }
  const width = Math.min(workers, selection.length);
  const spans = Array.from({ length: width }, () => ({ input: 0, output: 0 }));
  let inputLeft = budget.limits.maxSourceBytes - used.sourceBytes;
  const jobs = selection.map((index, slot) => {
    if (!Number.isSafeInteger(index) || index < 0 || index >= members.length) {
      throw new RangeError("Lzip member index is out of range.");
    }
    const member = members[index]!;
    if (
      member.packedBytes > inputLeft || member.packedBytes > lzipBufferedBytes ||
      member.decodedBytes > BigInt(lzipBufferedBytes)
    ) {
      throw new FormatError("budget-exceeded", "Lzip member exceeds the input or decoded extent.");
    }
    const decoded = Number(member.decodedBytes);
    inputLeft -= member.packedBytes;
    budget.decoded(decoded);
    budget.output(decoded);
    const span = spans[slot % width]!;
    span.input = Math.max(span.input, member.packedBytes);
    span.output = Math.max(span.output, decoded);
    return { ...member, decoded };
  });

  active.throwIfAborted();
  const arena = createSharedArena(module, operation);
  // Each Worker needs its output span and the private staging buffer that
  // keeps that span untouched until the checksum succeeds.
  const peak = spans.reduce(
    (bytes, { input, output }) => bytes + input + 2 * output + arena.laneBytes + decoderBytes,
    sharedInitialBytes,
  );
  if (peak > sharedMaximumBytes) {
    throw new FormatError("budget-exceeded", "Lzip Worker spans exceed the shared Wasm memory ceiling.");
  }
  const owned = new Set<DedicatedWorkerType>();
  const lanes = spans.map(({ input, output }) => {
    const lane = createStreamLane(arena, input, output, 0);
    return openSharedStream(
      kind,
      "shared Lzip",
      () => {
        const worker = createWorker();
        if (owned.has(worker)) throw new TypeError("Each Lzip lane needs its own Worker.");
        owned.add(worker);
        return worker;
      },
      replyTimeoutMs,
      () => lane,
      0,
      (status, _, copy, _length, capacity) => {
        checkLzipStatus(status);
        return copy(capacity);
      },
    );
  });

  const result: Uint8Array<ArrayBuffer>[] = [];
  let failures: unknown[] = [];
  try {
    for (let start = 0; start < jobs.length; start += width) {
      const pending: Promise<Uint8Array<ArrayBuffer>>[] = [];
      for (const { offset, packedBytes, decoded } of jobs.slice(start, start + width)) {
        // A borrowed source may reuse its span at the next read. step copies
        // it synchronously before the next member's range request starts.
        const packed = await raceAbort(budget.read(offset, packedBytes), active);
        active.throwIfAborted();
        const work = lanes[pending.length]!.step(packed, decoded, true);
        // Stop waiting for a later range if a running Worker fails first.
        void work.catch((reason) => lifetime.abort(reason));
        pending.push(work);
      }
      result.push(...await raceAbort(Promise.all(pending), active));
    }
    active.throwIfAborted();
  } catch (reason) {
    failures = [reason];
  } finally {
    lifetime.abort(failures[0]);
    const settled = await Promise.allSettled(lanes.map((lane) => lane.close(failures[0])));
    await close([], [
      ...failures,
      ...settled.flatMap((release) => release.status === "rejected" ? [release.reason] : []),
    ]);
  }
  return result;
}
