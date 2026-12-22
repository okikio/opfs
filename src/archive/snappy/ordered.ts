/** A Snappy frame owner with up to four independent encoding jobs in flight. @module */
import { raceAbort } from "../../cancellation.ts";
import { close } from "../../close.ts";
import { createView } from "../../format/field.ts";
import type { ByteSource } from "../../source.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import { snappyChunkBytes } from "./frame.ts";
import { openSnappyWrite, snappyIdentifier, type SnappyStrategyType, type SnappyWriteOptionsType } from "./write.ts";

/** Common lifetime options for dedicated writer Workers. */
export interface SnappyWorkerOptionsType extends Omit<SnappyWriteOptionsType, "native"> {
  /** Return a fresh trusted Worker for each active slot. The frame owner terminates it. */
  readonly createWorker: () => DedicatedWorkerType;
  /** One to four concurrent jobs. Defaults to two. */
  readonly workers?: number;
  /** Per-request reply deadline including startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

export interface SnappyWriteLaneType {
  /** Copies or transfers the borrowed bytes before returning its reply promise. */
  step(input: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
  close(reason?: unknown): void | Promise<void>;
}

type OpenLanes = (
  createWorker: SnappyWorkerOptionsType["createWorker"],
  workers: number,
  strategy: SnappyStrategyType,
  replyTimeoutMs: number,
  signal: AbortSignal,
) => SnappyWriteLaneType[];

/** Dispatch independent chunks while keeping source reads, budget charges and publication in frame order. */
export async function* writeOrderedSnappy(
  source: ByteSource,
  { createWorker, workers = 2, replyTimeoutMs = 30_000, signal, ...options }: SnappyWorkerOptionsType,
  openLanes: OpenLanes,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  if (typeof createWorker !== "function") throw new TypeError("Snappy requires a Worker factory.");
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("Snappy writing requires one to four Workers.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid Snappy Worker reply timeout.");
  }
  signal?.throwIfAborted();
  const lifetime = new AbortController();
  const { size, strategy, budget } = openSnappyWrite(source, { ...options, signal: lifetime.signal });
  budget.output(10);
  signal?.throwIfAborted();
  yield snappyIdentifier();
  signal?.throwIfAborted();

  const count = Math.min(workers, Math.ceil(size / snappyChunkBytes));
  if (count === 0) return;
  const active = new Set<DedicatedWorkerType>();
  const fresh = () => {
    const worker = createWorker();
    if (active.has(worker)) throw new TypeError("Each Snappy writing slot needs a distinct Worker.");
    active.add(worker);
    return worker;
  };
  let lanes: SnappyWriteLaneType[] | undefined;
  let retirement: Promise<void> | undefined;
  function retire(reason?: unknown): Promise<void> {
    lifetime.abort(reason);
    return retirement ??= Promise.resolve().then(async () => {
      const results = await Promise.allSettled(
        lanes?.map((lane) => Promise.resolve().then(() => lane.close(reason))) ?? [],
      );
      lanes = undefined;
      active.clear();
      await close([], results.flatMap((result) => result.status === "rejected" ? [result.reason] : []));
    });
  }
  function abort(): void {
    void retire(signal?.reason).catch(() => {});
  }
  signal?.addEventListener("abort", abort, { once: true });

  const queue: Promise<Uint8Array<ArrayBuffer>>[] = [];
  let ordered = Promise.resolve();
  let next = 0, at = 0;
  let primary: unknown[] = [];
  try {
    while (at < size || queue.length > 0) {
      while (at < size && queue.length < count) {
        const offset = at, length = Math.min(snappyChunkBytes, size - offset), slot = next++ % count;
        at += length;
        // Do not start the next read until this lane has taken its own copy of a possibly reused source view.
        const launched: Promise<{ packet: Promise<Uint8Array<ArrayBuffer>> }> = ordered.then(async () => {
          lifetime.signal.throwIfAborted();
          budget.decoded(length);
          const input = await budget.read(offset, length);
          lifetime.signal.throwIfAborted();
          lanes ??= openLanes(fresh, count, strategy, replyTimeoutMs, lifetime.signal);
          return { packet: lanes[slot]!.step(input) };
        });
        ordered = launched.then(() => {});
        void ordered.catch(() => {});
        const packet = launched.then(({ packet }) => packet);
        void packet.catch(() => {});
        queue.push(packet);
      }
      const packet = await raceAbort(queue.shift()!, lifetime.signal);
      lifetime.signal.throwIfAborted();
      budget.output(packet.length);
      lifetime.signal.throwIfAborted();
      yield packet;
    }
  } catch (reason) {
    primary = [reason];
  } finally {
    signal?.removeEventListener("abort", abort);
    await close([() => retire(primary[0])], primary);
  }
}

/** Check the packet extent and framing before granting its bytes to the frame owner. */
export function checkSnappyWorkerPacket(
  packet: Uint8Array<ArrayBuffer> | undefined,
  plain: number,
  strategy: SnappyStrategyType,
): Uint8Array<ArrayBuffer> {
  if (!(packet instanceof Uint8Array) || !(packet.buffer instanceof ArrayBuffer) || packet.length < 9) {
    throw new TypeError("Invalid Snappy writer Worker packet.");
  }
  const header = createView(packet).getUint32(0, true), tag = header & 255;
  if (
    header >>> 8 !== packet.length - 4 ||
    (tag === 1 ? packet.length !== plain + 8 : tag !== 0 || strategy === "stored" || packet.length >= plain + 8)
  ) throw new TypeError("Invalid Snappy writer Worker packet extent.");
  return packet;
}
