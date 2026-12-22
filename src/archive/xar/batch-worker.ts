/** Positional XAR batches use a one-shot Worker and a private port for exact source reads. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { isBuffer, isBytes } from "../../bytes.ts";
import { close } from "../../close.ts";
import { FormatError, type FormatErrorCodeType } from "../../format/error.ts";
import {
  admitXarBatchItems,
  type XarBatchItemType,
  type XarBatchReadSource,
  type XarSelectionType,
} from "../../native/xar.ts";
import { assertExtent, type ByteSource, createSourceBudget } from "../../source.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import {
  checkXarWorkerSelection,
  refuseXarWorker,
  type XarWorkerOptionsType,
  type XarWorkerSelectionType,
} from "./worker.ts";

export type { WorkerMessageScope } from "../../worker/request.ts";

export type { XarBatchReadSource } from "../../native/xar.ts";

const kind = "xar-positional-batch";
const chunk = 64 * 1024;
const stateBytes = Int32Array.BYTES_PER_ELEMENT;
type ErrorType = FormatErrorCodeType | "range" | "worker";

interface JobType {
  readonly kind: typeof kind;
  readonly size: number;
  readonly items: readonly XarBatchItemType[];
  readonly verify: boolean;
  readonly port: MessagePort;
  readonly shared?: SharedArrayBuffer;
  readonly lane?: unknown;
}

interface RangeType {
  readonly id: number;
  readonly offset: number;
  readonly length: number;
}

interface DeliveryType {
  readonly id: number;
  readonly bytes?: ArrayBuffer;
}

type LaneSelection = XarWorkerSelectionType & Partial<Pick<XarSelectionType, "packedBytes" | "decodedBytes">>;
type LaneResult = Omit<LaneSelection, "bytes"> & { readonly bytes: Uint8Array<ArrayBuffer> };

type ReplyType =
  | { readonly kind: typeof kind; readonly selections: LaneSelection[] }
  | { readonly kind: typeof kind; readonly error: ErrorType };

/** The Worker can use the portable reader or a disposable, positional Wasm reader. */
export type XarBatchWorkerBackendType =
  | { readonly subtle: SubtleCrypto }
  | {
    readonly openNative: () =>
      | (Disposable & { readonly readXarBatchAt: XarBatchReadSource })
      | Promise<Disposable & { readonly readXarBatchAt: XarBatchReadSource }>;
  };

/** Read a batch in a dedicated Worker. The source remains with the caller. */
export async function readXarBatchWorker(
  source: ByteSource,
  items: readonly XarBatchItemType[],
  options: XarWorkerOptionsType,
): Promise<XarWorkerSelectionType[]> {
  const results = await readXarBatchLane(source, items, options);
  return results.map(({ bytes, archived, extracted }) => ({ bytes, archived, extracted }));
}

/** Send a batch with optional configuration for an imported-memory lane. */
export async function readXarBatchLane(
  source: ByteSource,
  items: readonly XarBatchItemType[],
  { createWorker, transport = "transfer", verify = true, replyTimeoutMs = 30_000, signal }: XarWorkerOptionsType,
  lane?: unknown,
): Promise<LaneResult[]> {
  signal?.throwIfAborted();
  const { size, stability } = source;
  assertExtent(size, 0, 0);
  if (stability !== "immutable" && stability !== "provider" && stability !== "caller") {
    throw new TypeError("XAR positional Workers require a stable source.");
  }
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid XAR Worker reply timeout.");
  }
  if (transport !== "transfer" && transport !== "shared") throw new TypeError("Invalid XAR Worker transport.");
  const { selections } = admitXarBatchItems(items);
  let shared: SharedArrayBuffer | undefined;
  if (transport === "shared") {
    if (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false) {
      throw new TypeError("XAR Worker shared transport requires an isolated SharedArrayBuffer host.");
    }
    shared = new SharedArrayBuffer(stateBytes + chunk);
  }
  return await runBatch(
    source.read.bind(source),
    {
      kind,
      size,
      items: selections.map(({ path, offset, length, attribute }) => ({
        path,
        offset,
        length,
        ...(attribute === undefined ? {} : { attribute }),
      })),
      verify: verify !== false,
      ...(lane === undefined ? {} : { lane }),
      ...(shared ? { shared } : {}),
    },
    createWorker,
    replyTimeoutMs,
    signal,
  );
}

/** Serve bounded source reads for the lifetime of one batch and retire both endpoints on exit. */
async function runBatch(
  read: ByteSource["read"],
  job: Omit<JobType, "port">,
  createWorker: () => DedicatedWorkerType,
  timeout: number,
  signal?: AbortSignal,
): Promise<LaneResult[]> {
  const controller = new AbortController();
  const lifetime = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  const { port1: host, port2: remote } = new MessageChannel();
  let worker: DedicatedWorkerType | undefined;
  let failure: { readonly reason: unknown } | undefined;
  let expected = 1, busy = false;
  // The native batch can use its full member budget plus TOC framing and digest.
  const budget = createSourceBudget({ maxBytes: 65 * 1024 * 1024 + 28 + 64, maxRequests: 4096 });
  const shared = job.shared;
  const state = shared && new Int32Array(shared, 0, 1);
  const fail = (reason: unknown) => {
    if (lifetime.aborted) return;
    failure = { reason };
    controller.abort(reason);
  };
  const damaged = () => fail(new TypeError("Invalid XAR Worker source message."));
  const supply = async ({ data }: MessageEvent<RangeType>) => {
    try {
      if (lifetime.aborted) return;
      if (busy || data?.id !== expected || !Number.isInteger(data.length) || data.length < 1 || data.length > chunk) {
        throw new RangeError("Invalid XAR Worker source request.");
      }
      const { id, offset, length } = data;
      assertExtent(job.size, offset, length);
      if (state && Atomics.load(state, 0) !== 0) {
        throw new Error("The XAR Worker has not released its source span.");
      }
      budget.reserve(length);
      busy = true;
      const bytes = await read(offset, length, { signal: lifetime });
      lifetime.throwIfAborted();
      if (!isBytes(bytes) || bytes.length !== length) throw new RangeError("XAR source returned an inexact range.");
      if (shared && state) {
        if (Atomics.load(state, 0) !== 0) throw new Error("The XAR Worker has not released its source span.");
        new Uint8Array(shared, stateBytes, length).set(bytes);
        Atomics.store(state, 0, 1);
        host.postMessage({ id } satisfies DeliveryType);
      } else {
        const owned = Uint8Array.from(bytes).buffer;
        host.postMessage({ id, bytes: owned } satisfies DeliveryType, [owned]);
      }
      expected++;
      busy = false;
    } catch (reason) {
      fail(reason);
    }
  };
  const failures: unknown[] = [];
  try {
    host.addEventListener("message", supply);
    host.addEventListener("messageerror", damaged);
    host.start();
    lifetime.throwIfAborted();
    worker = createWorker();
    const selections = await requestWorker(
      worker,
      { ...job, port: remote } satisfies JobType,
      "positional XAR",
      lifetime,
      timeout,
      (reply: ReplyType) => {
        if (reply?.kind !== kind || busy) throw new TypeError("Invalid XAR Worker batch reply.");
        if ("error" in reply) refuseXarWorker(reply.error);
        if (!Array.isArray(reply.selections) || reply.selections.length !== job.items.length) {
          throw new TypeError("Invalid XAR Worker batch width.");
        }
        return Array.from(job.items, (item, at) => {
          const selection = reply.selections[at]!;
          const preview = checkXarWorkerSelection(selection, item.length);
          if (selection.packedBytes === undefined && selection.decodedBytes === undefined) return preview;
          const { packedBytes, decodedBytes } = selection;
          if (
            packedBytes === undefined || decodedBytes === undefined ||
            !Number.isSafeInteger(packedBytes) || packedBytes < 0 ||
            !Number.isSafeInteger(decodedBytes) || decodedBytes < 0
          ) throw new TypeError("Invalid XAR Worker batch receipt.");
          return { ...preview, packedBytes, decodedBytes };
        });
      },
      [remote],
    );
    lifetime.throwIfAborted();
    return selections;
  } catch (reason) {
    const primary = failure ? failure.reason : reason;
    failures.push(primary);
    controller.abort(primary);
    throw primary;
  } finally {
    host.removeEventListener("message", supply);
    host.removeEventListener("messageerror", damaged);
    await close([() => host.close(), () => remote.close(), () => worker?.terminate()], failures);
  }
}

/** Install the handler on an exclusive dedicated Worker endpoint. */
export function serveXarBatchWorker(scope: WorkerMessageScope, backend: XarBatchWorkerBackendType): () => void {
  return serveXarBatchLane(scope, () => backend);
}

/** Open the backend supplied by the owner of this lane after the job arrives. */
export function serveXarBatchLane(
  scope: WorkerMessageScope,
  selectBackend: (lane: unknown) => XarBatchWorkerBackendType,
): () => void {
  const stop = () => scope.removeEventListener("message", receive);
  const receive = async ({ data }: MessageEvent<JobType>) => {
    if (data?.kind !== kind) return;
    stop();
    try {
      assertExtent(data.size, 0, 0);
      if (!(data.port instanceof MessagePort)) throw new TypeError("Invalid XAR Worker source port.");
      const source = remoteSource(data);
      const { selections } = admitXarBatchItems(data.items);
      const items = selections.map(({ path, offset, length, attribute }) => ({
        path,
        offset,
        length,
        ...(attribute === undefined ? {} : { attribute }),
      }));
      const options = { verify: data.verify !== false };
      let selectionsRead: LaneSelection[];
      const backend = selectBackend(data.lane);
      if ("openNative" in backend) {
        using native = await backend.openNative();
        selectionsRead = await native.readXarBatchAt(source, items, options);
      } else {
        const { openXar } = await import("./mod.ts");
        const archive = await openXar(source, { subtle: backend.subtle });
        const paths = new Map(archive.entries.map(({ path, id }) => [path, id]));
        const ranges = items.map(({ path, offset, length, attribute }) => {
          const id = paths.get(path);
          if (id === undefined) throw new RangeError("XAR file path was not found.");
          return { id, offset, length, ...(attribute === undefined ? {} : { attribute }) };
        });
        selectionsRead = await archive.readBatch(ranges, options);
      }
      const transfers: ArrayBuffer[] = [];
      const owned = selectionsRead.map(({ bytes, archived, extracted, packedBytes, decodedBytes }) => {
        const output = Uint8Array.from(bytes);
        transfers.push(output.buffer);
        return {
          bytes: output,
          archived,
          extracted,
          ...(packedBytes === undefined || decodedBytes === undefined ? {} : { packedBytes, decodedBytes }),
        };
      });
      scope.postMessage({ kind, selections: owned } satisfies ReplyType, transfers);
    } catch (reason) {
      const error = reason instanceof FormatError ? reason.code : reason instanceof RangeError ? "range" : "worker";
      scope.postMessage({ kind, error } satisfies ReplyType);
    } finally {
      if (data.port instanceof MessagePort) data.port.close();
    }
  };
  scope.addEventListener("message", receive);
  return stop;
}

/** Borrow one source span at a time. Shared bytes are copied before releasing their slot. */
function remoteSource({ port, size, shared }: JobType): ByteSource {
  if (shared !== undefined && !(shared instanceof SharedArrayBuffer && shared.byteLength === stateBytes + chunk)) {
    throw new TypeError("Invalid XAR Worker shared source slot.");
  }
  const state = shared && new Int32Array(shared, 0, 1);
  let last = 0, pending = false;
  port.start();
  return {
    size,
    stability: "caller",
    read(offset, length) {
      assertExtent(size, offset, length);
      if (length === 0) return Promise.resolve(new Uint8Array());
      if (pending || length > chunk) return Promise.reject(new RangeError("Invalid XAR Worker source span."));
      pending = true;
      const id = ++last;
      return new Promise((resolve, reject) => {
        const off = () => {
          pending = false;
          port.removeEventListener("message", receive);
          port.removeEventListener("messageerror", damaged);
        };
        const fail = (reason: unknown) => {
          off();
          reject(reason);
        };
        const damaged = () => fail(new TypeError("Invalid XAR Worker source delivery."));
        const receive = ({ data }: MessageEvent<DeliveryType>) => {
          try {
            if (data?.id !== id) throw new TypeError("Unexpected XAR Worker source delivery.");
            let bytes: Uint8Array;
            if (shared && state) {
              if (Atomics.load(state, 0) !== 1) throw new TypeError("The XAR Worker source span was not published.");
              bytes = Uint8Array.from(new Uint8Array(shared, stateBytes, length));
              Atomics.store(state, 0, 0);
            } else {
              if (!isBuffer(data.bytes) || data.bytes.byteLength !== length) {
                throw new RangeError("The XAR Worker source delivery was inexact.");
              }
              bytes = new Uint8Array(data.bytes);
            }
            off();
            resolve(bytes);
          } catch (reason) {
            fail(reason);
          }
        };
        port.addEventListener("message", receive);
        port.addEventListener("messageerror", damaged);
        try {
          port.postMessage({ id, offset, length } satisfies RangeType);
        } catch (reason) {
          fail(reason);
        }
      });
    },
  };
}
