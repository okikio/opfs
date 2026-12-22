/** Read a buffered XAR member through a dedicated, one-shot Worker. @module */
import { isBuffer } from "../../bytes.ts";
import { close } from "../../close.ts";
import { FormatError, type FormatErrorCodeType } from "../../format/error.ts";
import { admitXar, type XarRead } from "../../native/xar.ts";
import { createByteSource } from "../../source.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import type { XarReadType } from "./types.ts";

const kind = "xar-worker-read";
const controlBytes = Int32Array.BYTES_PER_ELEMENT;
type ScopeType = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage">;

/** The selection is owned by the recipient, including when the input used shared memory. */
export type XarWorkerSelectionType = Pick<XarReadType, "bytes" | "archived" | "extracted">;

/** A one-shot Worker factory and the transfer mode for the input snapshot. */
export interface XarWorkerOptionsType {
  readonly createWorker: () => DedicatedWorkerType;
  readonly transport?: "transfer" | "shared";
  readonly verify?: boolean;
  readonly replyTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Supply an explicit digest capability for portable reads, or an initialized Wasm reader. */
export type XarWorkerBackendType =
  | { readonly subtle: SubtleCrypto }
  | {
    readonly openNative: () =>
      | ({ readonly readXar: XarRead } & Disposable)
      | Promise<{ readonly readXar: XarRead } & Disposable>;
  };

interface JobType {
  readonly kind: typeof kind;
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly verify: boolean;
}

type ReplyType =
  | ({ readonly kind: typeof kind } & XarWorkerSelectionType)
  | { readonly kind: typeof kind; readonly error: FormatErrorCodeType | "range" | "worker" };

/** Install a one-shot handler on an exclusive endpoint owned by the caller. */
export function serveXarWorker(scope: ScopeType, backend: XarWorkerBackendType): () => void {
  const stop = () => scope.removeEventListener("message", receive);
  const receive = async ({ data }: MessageEvent<JobType>) => {
    if (data?.kind !== kind) return;
    stop();
    try {
      const { input, path, offset, length, verify } = data;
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
      admitXar(bytes, path, offset, length);
      let selection: XarWorkerSelectionType;
      if ("openNative" in backend) {
        using native = await backend.openNative();
        selection = native.readXar(bytes, path, offset, length, { verify });
      } else {
        const { openXar } = await import("./mod.ts");
        const archive = await openXar(createByteSource(bytes), { subtle: backend.subtle });
        const entry = archive.entries.find((entry) => entry.type === "file" && entry.path === path);
        if (!entry) throw new RangeError("XAR file path was not found.");
        selection = await archive.read(entry.id, { offset, length, verify });
      }
      const output = Uint8Array.from(selection.bytes);
      scope.postMessage(
        { kind, bytes: output, archived: selection.archived, extracted: selection.extracted } satisfies ReplyType,
        [output.buffer],
      );
    } catch (reason) {
      const error = reason instanceof FormatError ? reason.code : reason instanceof RangeError ? "range" : "worker";
      scope.postMessage({ kind, error } satisfies ReplyType);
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
export async function readXarWorker(
  source: Uint8Array,
  path: string,
  offset: number,
  length: number,
  {
    createWorker,
    transport = "transfer",
    verify = true,
    replyTimeoutMs = 30_000,
    signal = new AbortController().signal,
  }: XarWorkerOptionsType,
): Promise<XarWorkerSelectionType> {
  signal.throwIfAborted();
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid XAR Worker reply timeout.");
  }
  if (transport !== "transfer" && transport !== "shared") throw new TypeError("Invalid XAR Worker transport.");
  const { bytes } = admitXar(source, path, offset, length);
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
      { kind, input, path, offset, length, verify } satisfies JobType,
      "XAR",
      signal,
      replyTimeoutMs,
      (reply: ReplyType) => selection(reply, length),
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

/** Accept only the protocol's bounded reply and known error categories. */
function selection(reply: ReplyType, length: number): XarWorkerSelectionType {
  if (reply?.kind !== kind) throw new TypeError("Invalid XAR Worker reply.");
  if ("error" in reply) {
    switch (reply.error) {
      case "range":
        throw new RangeError("XAR Worker could not select the member range.");
      case "budget-exceeded":
      case "checksum-mismatch":
      case "invalid-archive":
      case "unsupported-profile":
        throw new FormatError(reply.error, "XAR Worker refused the archive or member.");
      default:
        throw new Error("The XAR Worker could not read the member.");
    }
  }
  const states = ["not-provided", "pending", "verified"];
  if (
    !(reply.bytes instanceof Uint8Array) || !isBuffer(reply.bytes.buffer) ||
    reply.bytes.byteOffset !== 0 || reply.bytes.byteLength !== length || reply.bytes.buffer.byteLength !== length ||
    !states.includes(reply.archived) || !states.includes(reply.extracted)
  ) throw new TypeError("Invalid XAR Worker selection.");
  return { bytes: reply.bytes, archived: reply.archived, extracted: reply.extracted };
}
