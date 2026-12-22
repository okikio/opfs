/** Positional XAR ranges decoded by dedicated lanes in one imported-memory Wasm arena. @module */
import { readXarBatchLane, type XarBatchWorkerBackendType } from "../../archive/xar/batch-worker.ts";
import type { XarWorkerOptionsType } from "../../archive/xar/worker.ts";
import { isBytes } from "../../bytes.ts";
import { assertExtent, type ByteSource } from "../../source.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import { createWasmCall, type WasmAllocatorType } from "../wasm-memory.ts";
import { admitXarBatchItems, type XarSelectionType } from "../xar.ts";
import { createXarWasmBatch, type XarBatchExportsType } from "../xar-wasm.ts";
import { createSharedArena, openSharedLane, type SharedLaneType } from "./arena.ts";
import type { SharedXarOptionsType, SharedXarRangeType } from "./xar.ts";

export type { XarSelectionType } from "../xar.ts";

const operation = "opfs_xar_batch_header";
const maxLanes = 4;
const headerBytes = 28;
const chunkBytes = 1 << 16;

/** Configure the shared execution arena and its independent range transport. */
export interface SharedXarAtOptionsType extends SharedXarOptionsType {
  /** Ranges are transferred by default. Shared transport uses a separate input slot per lane. */
  readonly transport?: NonNullable<XarWorkerOptionsType["transport"]>;
}

/**
 * Read one to four positional previews in parallel. All lanes share the Wasm
 * memory and have independent stacks, TLS and results. The caller owns its
 * snapshot, and neither previews nor receipts are returned after a lane fails.
 */
export async function readSharedXarBatchAt(
  source: ByteSource,
  ranges: readonly SharedXarRangeType[],
  options: SharedXarAtOptionsType,
): Promise<XarSelectionType[]> {
  const { module, createWorker, signal, ...laneOptions } = options;
  signal?.throwIfAborted();
  const snapshot = capture(source);
  assertExtent(snapshot.size, 0, 0);
  if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > maxLanes) {
    throw new RangeError("A shared positional XAR read needs one to four ranges.");
  }
  const { selections } = admitXarBatchItems(ranges);
  signal?.throwIfAborted();
  const { lane } = createSharedArena(module, operation);
  // Partition every stack and TLS region before a lane can use the arena allocator.
  const lanes = selections.map(() => lane());
  const lifetime = new AbortController();
  const pending = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const cached = metadataSource(snapshot, pending);
  const workers = new Set<DedicatedWorkerType>();
  const jobs = selections.map(async ({ path, offset, length, attribute }, index) => {
    const [preview] = await readXarBatchLane(cached, [{
      path,
      offset,
      length,
      ...(attribute === undefined ? {} : { attribute }),
    }], {
      ...laneOptions,
      createWorker() {
        const worker = createWorker();
        if (workers.has(worker)) throw new TypeError("Each XAR range needs its own Worker.");
        workers.add(worker);
        return worker;
      },
      signal: pending,
    }, lanes[index]);
    if (!preview || preview.packedBytes === undefined || preview.decodedBytes === undefined) {
      throw new TypeError("Missing shared positional XAR receipt.");
    }
    return {
      bytes: preview.bytes,
      packedBytes: preview.packedBytes,
      decodedBytes: preview.decodedBytes,
      archived: preview.archived,
      extracted: preview.extracted,
    };
  });
  try {
    const result = await Promise.all(jobs);
    pending.throwIfAborted();
    return result;
  } catch (error) {
    lifetime.abort(error);
    // Every lane retires its Worker and ports. An interrupted allocator can leave
    // the arena poisoned, so no caller or future batch can reuse this memory.
    await Promise.allSettled(jobs);
    throw error;
  }
}

/** Capture the read authority once so callbacks cannot replace it between lanes. */
function capture(source: ByteSource): ByteSource {
  const { size, stability } = source;
  if (stability !== "immutable" && stability !== "provider" && stability !== "caller") {
    throw new TypeError("Shared positional XAR requires a stable source.");
  }
  return { size, stability, read: source.read.bind(source) };
}

/** Coalesce exact header/TOC reads only. Payload and digest ranges remain lane reads. */
function metadataSource(source: ByteSource, signal: AbortSignal): ByteSource {
  const cached = new Map<number, Promise<Uint8Array>>();
  let end = headerBytes;
  return {
    ...source,
    async read(offset, length, options) {
      const header = offset === 0 && length === headerBytes;
      const toc = offset >= headerBytes && offset < end && (offset - headerBytes) % chunkBytes === 0 &&
        length === Math.min(chunkBytes, end - offset);
      if (!header && !toc) return await source.read(offset, length, options);
      let span = cached.get(offset);
      if (!span) {
        span = (async () => {
          const bytes = await source.read(offset, length, { signal });
          signal.throwIfAborted();
          if (!isBytes(bytes) || bytes.length !== length) throw new RangeError("XAR source returned an inexact range.");
          const owned = Uint8Array.from(bytes);
          if (header) {
            // This width only bounds caching. Every lane admits and verifies its own TOC in Rust.
            const width = new DataView(owned.buffer).getBigUint64(8);
            if (width <= (1n << 20n) && width <= BigInt(source.size - headerBytes)) end += Number(width);
          }
          return owned;
        })();
        cached.set(offset, span);
      }
      return await span;
    },
  };
}

/** Open a positional backend on the stack and TLS already partitioned for this lane. */
export function sharedXarBatchBackend(value: unknown): XarBatchWorkerBackendType {
  if (!value || typeof value !== "object") throw new TypeError("Missing shared positional XAR lane.");
  const { module, memory, stack, tls } = value as SharedLaneType;
  if (
    !(module instanceof WebAssembly.Module) || !(memory instanceof WebAssembly.Memory) ||
    !Number.isSafeInteger(stack) || !Number.isSafeInteger(tls) || stack < 16 || tls < 1 ||
    stack > memory.buffer.byteLength || tls >= memory.buffer.byteLength
  ) throw new TypeError("Invalid shared positional XAR lane.");
  return {
    openNative() {
      const exports = openSharedLane({ module, memory, stack, tls }, operation) as unknown as
        & XarBatchExportsType
        & WasmAllocatorType;
      const open = new Set<number>();
      let disposed = false;
      const live = () => {
        if (disposed) throw new TypeError("The shared XAR lane was disposed.");
      };
      return {
        readXarBatchAt: createXarWasmBatch(exports, memory, createWasmCall(exports, memory), open, live),
        [Symbol.dispose]() {
          disposed = true;
          for (const handle of open) exports.opfs_close(handle);
          open.clear();
        },
      };
    },
  };
}
