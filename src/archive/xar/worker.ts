/** Read a buffered XAR member through a dedicated, one-shot Worker. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { isBuffer } from "../../bytes.ts";
import { close } from "../../close.ts";
import { FormatError, type FormatErrorCodeType } from "../../format/error.ts";
import { admitXar, admitXarIndex, type XarIndex, type XarIndexType, type XarRead } from "../../native/xar.ts";
import { createByteSource } from "../../source.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import type { XarReadType } from "./types.ts";

export type { DedicatedWorkerType, WorkerMessageScope } from "../../worker/request.ts";

const kind = "xar-worker-read";
const indexKind = "xar-worker-index";
const controlBytes = Int32Array.BYTES_PER_ELEMENT;

/** The selection is owned by the recipient, including when the input used shared memory. */
export type XarWorkerSelectionType = Pick<XarReadType, "bytes" | "archived" | "extracted">;

/** A one-shot Worker factory and the transfer mode for the input snapshot. */
export interface XarWorkerOptionsType {
  /** Factory for a fresh, trusted dedicated Worker. The operation terminates it. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Transfer an owned snapshot by default or share a stable input span with the Worker. */
  readonly transport?: "transfer" | "shared";
  /** Verify declared member checksums when true. Defaults to true. */
  readonly verify?: boolean;
  /** Maximum time to receive a reply from the Worker, including startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
  /** Optional cancellation signal owned by the caller. */
  readonly signal?: AbortSignal;
}

/** Supply an explicit digest capability for portable reads, or an initialized Wasm reader. */
export type XarWorkerBackendType =
  | { readonly subtle: SubtleCrypto }
  | {
    readonly openNative: () =>
      | XarWorkerNativeType
      | Promise<XarWorkerNativeType>;
  };

/** Initialized native reader owned by the Worker. Indexing is available when the artifact exports it. */
export type XarWorkerNativeType = Disposable & { readonly readXar: XarRead; readonly indexXar?: XarIndex };

interface ReadType {
  readonly kind: typeof kind;
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly verify: boolean;
  readonly attribute?: string;
}

type TaskType = ReadType | { readonly kind: typeof indexKind };
type JobType = TaskType & { readonly input: ArrayBuffer | SharedArrayBuffer };

type ReplyType =
  | ({ readonly kind: typeof kind } & XarWorkerSelectionType)
  | { readonly kind: typeof indexKind; readonly index: XarIndexType }
  | { readonly kind: TaskType["kind"]; readonly error: FormatErrorCodeType | "range" | "worker" };

/** Install a one-shot handler on an exclusive endpoint owned by the caller. */
export function serveXarWorker(scope: WorkerMessageScope, backend: XarWorkerBackendType): () => void {
  const stop = () => scope.removeEventListener("message", receive);
  const receive = async ({ data }: MessageEvent<JobType>) => {
    if (data?.kind !== kind && data?.kind !== indexKind) return;
    stop();
    try {
      const { input } = data;
      let bytes: Uint8Array;
      if (isBuffer(input)) {
        bytes = new Uint8Array(input);
      } else if (
        typeof SharedArrayBuffer === "function" && input instanceof SharedArrayBuffer &&
        input.byteLength >= controlBytes
      ) {
        const state = new Int32Array(input, 0, 1);
        if (Atomics.exchange(state, 0, 0) !== 1) throw new TypeError("The XAR Worker input was not published.");
        bytes = new Uint8Array(input, controlBytes);
      } else {
        throw new TypeError("Invalid XAR Worker input.");
      }
      if (data.kind === indexKind) {
        admitXarIndex(bytes);
        let index: XarIndexType;
        if ("openNative" in backend) {
          using native = await backend.openNative();
          if (!native.indexXar) {
            throw new FormatError("unsupported-profile", "The XAR Worker backend cannot index archives.");
          }
          index = native.indexXar(bytes);
        } else {
          const { openXar } = await import("./mod.ts");
          const { entries, heapOffset, toc: { checksum, status } } = await openXar(createByteSource(bytes), {
            subtle: backend.subtle,
          });
          if (status === "pending") throw new TypeError("The XAR Worker did not verify the TOC.");
          index = { entries, heapOffset, toc: { checksum, status } };
        }
        scope.postMessage({ kind: indexKind, index } satisfies ReplyType);
        return;
      }
      const { path, offset, length, verify, attribute } = data;
      const options = { verify, ...(attribute === undefined ? {} : { attribute }) };
      admitXar(bytes, path, offset, length, options);
      let selection: XarWorkerSelectionType;
      if ("openNative" in backend) {
        using native = await backend.openNative();
        selection = native.readXar(bytes, path, offset, length, options);
      } else {
        const { openXar } = await import("./mod.ts");
        const archive = await openXar(createByteSource(bytes), { subtle: backend.subtle });
        const entry = archive.entries.find((entry) => entry.path === path);
        if (!entry) throw new RangeError("XAR file path was not found.");
        selection = await archive.read(entry.id, { offset, length, ...options });
      }
      const output = Uint8Array.from(selection.bytes);
      scope.postMessage(
        { kind, bytes: output, archived: selection.archived, extracted: selection.extracted } satisfies ReplyType,
        [output.buffer],
      );
    } catch (reason) {
      const error = reason instanceof FormatError ? reason.code : reason instanceof RangeError ? "range" : "worker";
      scope.postMessage({ kind: data.kind, error } satisfies ReplyType);
    }
  };
  scope.addEventListener("message", receive);
  return stop;
}

/**
 * Read one path in a dedicated Worker. Transfer mode detaches an exact snapshot,
 * leaving the original input available to its caller. Shared mode publishes an
 * immutable snapshot with an atomic handoff. Output is always transferred back.
 */
export function readXarWorker(
  source: Uint8Array,
  path: string,
  offset: number,
  length: number,
  options: XarWorkerOptionsType & { readonly attribute?: string },
): Promise<XarWorkerSelectionType> {
  const { attribute } = options;
  const target = attribute === undefined ? {} : { attribute };
  return run(
    () => admitXar(source, path, offset, length, target).bytes,
    { kind, path, offset, length, verify: options.verify !== false, ...target },
    options,
    (reply) => selection(reply, length),
  );
}

/** Inspect a verified buffered XAR index in a dedicated Worker. */
export function indexXarWorker(
  source: Uint8Array,
  options: Omit<XarWorkerOptionsType, "verify">,
): Promise<XarIndexType> {
  return run(() => admitXarIndex(source), { kind: indexKind }, options, (reply) => {
    if (reply.kind !== indexKind) throw new TypeError("Invalid XAR Worker index reply.");
    const { index } = reply;
    if (
      !Number.isSafeInteger(index?.heapOffset) || index.heapOffset < 28 || !Array.isArray(index.entries) ||
      index.entries.length > 10_000 ||
      (index.toc?.status !== "verified" && index.toc?.status !== "not-provided")
    ) throw new TypeError("Invalid XAR Worker index.");
    return index;
  });
}

/** Own the input snapshot, the reply, and termination for either operation. */
async function run<Result>(
  admit: () => Uint8Array,
  task: TaskType,
  {
    createWorker,
    transport = "transfer",
    replyTimeoutMs = 30_000,
    signal = new AbortController().signal,
  }: Omit<XarWorkerOptionsType, "verify">,
  receive: (reply: Exclude<ReplyType, { error: string }>) => Result,
): Promise<Result> {
  signal.throwIfAborted();
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid XAR Worker reply timeout.");
  }
  if (transport !== "transfer" && transport !== "shared") throw new TypeError("Invalid XAR Worker transport.");
  const bytes = admit();
  let input: ArrayBuffer | SharedArrayBuffer;
  let transfers: Transferable[];
  if (transport === "shared") {
    if (typeof SharedArrayBuffer !== "function" || globalThis.crossOriginIsolated === false) {
      throw new TypeError("XAR Worker shared transport requires SharedArrayBuffer and an isolated browser context.");
    }
    input = new SharedArrayBuffer(controlBytes + bytes.length);
    new Uint8Array(input, controlBytes).set(bytes);
    Atomics.store(new Int32Array(input, 0, 1), 0, 1);
    transfers = [];
  } else {
    input = Uint8Array.from(bytes).buffer;
    transfers = [input];
  }

  const worker = createWorker();
  const failures: unknown[] = [];
  try {
    const result = await requestWorker(
      worker,
      { ...task, input } satisfies JobType,
      "XAR",
      signal,
      replyTimeoutMs,
      (reply: ReplyType) => {
        if (reply?.kind !== task.kind) throw new TypeError("Invalid XAR Worker reply.");
        if ("error" in reply) refuseXarWorker(reply.error);
        return receive(reply);
      },
      transfers,
    );
    signal.throwIfAborted();
    return result;
  } catch (reason) {
    failures.push(reason);
    throw reason;
  } finally {
    await close([() => worker.terminate()], failures);
  }
}

/** Preserve known error categories without giving the endpoint the caller's error authority. */
export function refuseXarWorker(error: FormatErrorCodeType | "range" | "worker"): never {
  switch (error) {
    case "range":
      throw new RangeError("XAR Worker could not select the member range.");
    case "budget-exceeded":
    case "checksum-mismatch":
    case "invalid-archive":
    case "unsupported-profile":
      throw new FormatError(error, "XAR Worker refused the archive or member.");
    default:
      throw new Error("The XAR Worker could not finish the request.");
  }
}

/** Validate the selected bytes and their scoped evidence. */
function selection(reply: Exclude<ReplyType, { error: string }>, length: number): XarWorkerSelectionType {
  if (reply.kind !== kind) throw new TypeError("Invalid XAR Worker selection reply.");
  return checkXarWorkerSelection(reply, length);
}

/** Validate one independently transferable preview from a Worker. */
export function checkXarWorkerSelection(
  reply: XarWorkerSelectionType,
  length: number,
): XarWorkerSelectionType & { readonly bytes: Uint8Array<ArrayBuffer> } {
  const states = ["not-provided", "pending", "verified"];
  if (
    !(reply?.bytes instanceof Uint8Array) || !isBuffer(reply.bytes.buffer) ||
    reply.bytes.byteOffset !== 0 || reply.bytes.byteLength !== length || reply.bytes.buffer.byteLength !== length ||
    !states.includes(reply.archived) || !states.includes(reply.extracted)
  ) throw new TypeError("Invalid XAR Worker selection.");
  return {
    bytes: reply.bytes as Uint8Array<ArrayBuffer>,
    archived: reply.archived,
    extracted: reply.extracted,
  };
}
