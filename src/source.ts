/** Explicit byte sources for archive access and checkpoint replay. @module */
import { assertInteger } from "./integer.ts";
import type { ObjectBackend, RevisionType } from "./driver/object.ts";
import { close } from "./close.ts";
import { isBytes, toView } from "./bytes.ts";

/** Cancellation is borrowed; each read owns only the work it starts. */
export interface SourceReadOptionsType {
  /** Stop this read's work without transferring disposal of the borrowed source. */
  readonly signal?: AbortSignal;
}

/** Known-size addressable bytes. A read must return exactly the admitted extent.
 *
 * Identity names an immutable snapshot or an explicit caller assertion. The
 * stability field describes the evidence; an identifier alone is not proof.
 * Implementations and their resources are borrowed by archive/transfer readers.
 */
export interface ByteSource {
  /** Exact source extent in bytes, within JavaScript's safe integer range. Stability is declared separately. */
  readonly size: number;
  /** Opaque snapshot name for replay comparison; it does not establish stability by itself. */
  readonly identity?: string;
  /** Immutable bytes, provider-enforced revision, or the caller's explicit no-mutation assertion. */
  readonly stability?: "immutable" | "provider" | "caller";
  /** Return exactly length bytes from offset or reject; no silent clamping is allowed. */
  read(offset: number, length: number, options?: SourceReadOptionsType): Promise<Uint8Array>;
}

/** A one-shot stream is not addressable or restartable merely because it has bytes. */
export interface StreamSourceType {
  /** The bytes. The source reads or cancels this stream. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Number of bytes in the stream, when it is known. */
  readonly size?: number;
}

/** Shared admission policy for physical reads across nested readers. */
export interface SourceBudgetOptionsType {
  /** Largest total of bytes that the budget admits. */
  readonly maxBytes: number;
  /** Largest number of read requests that the budget admits. */
  readonly maxRequests: number;
}

/** Counts reserved work, including failed requests, so retries cannot evade limits. */
export interface SourceBudget {
  /**
   * Charges one request of `bytes` bytes. Throws when a limit is reached.
   * @param bytes Bytes the request may return.
   */
  reserve(bytes: number): void;
  /** Returns the bytes and requests charged so far. */
  inspect(): { readonly bytes: number; readonly requests: number };
}

/**
 * Throws `RangeError` unless `offset` and `length` describe a complete extent inside a source of `size` bytes.
 *
 * Call it as the first statement of a `read(offset, length)` implementation, before any request:
 *
 * ```ts
 * async read(offset, length) {
 *   assertExtent(size, offset, length);
 *   // ...
 * }
 * ```
 *
 * All three values must be nonnegative safe integers. An extent that ends past `size` is refused rather than
 * clamped, so a caller never receives a short read that looks complete. "Extent" here is the source's own
 * byte span; HTTP `Range` selection lives in `range.ts`.
 */
export function assertExtent(size: number, offset: number, length: number): void {
  assertInteger(size, "size");
  assertInteger(offset, "offset");
  assertInteger(length, "length");
  if (offset > size || length > size - offset) throw new RangeError("Byte source extent exceeds its snapshot.");
}

/** Creates a per-operation ledger. Share the same value through nested source wrappers. */
export function createSourceBudget(options: SourceBudgetOptionsType): SourceBudget {
  const { maxBytes, maxRequests } = options;
  assertInteger(maxBytes, "maxBytes");
  assertInteger(maxRequests, "maxRequests");
  let bytes = 0;
  let requests = 0;
  return {
    reserve(length) {
      assertInteger(length, "length");
      if (length > maxBytes - bytes || requests >= maxRequests) throw new RangeError("Byte source budget exhausted.");
      bytes += length;
      requests++;
    },
    inspect: () => ({ bytes, requests }),
  };
}

/** Wraps an injected source with exact-read validation and a shared physical-read ledger.
 * No disposal ownership transfers. This accounts requested extents, not hidden
 * work inside an arbitrary implementation; that implementation must report its
 * own transport/decoder costs. Empty reads perform no source I/O.
 */
export function limitSource(source: ByteSource, budget: SourceBudget): ByteSource {
  const { size, identity, stability } = source;
  assertInteger(size, "size");
  return {
    size,
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
    async read(offset, length, options = {}) {
      options.signal?.throwIfAborted();
      assertExtent(size, offset, length);
      if (length === 0) return new Uint8Array();
      budget.reserve(length);
      const bytes = await source.read(offset, length, options);
      options.signal?.throwIfAborted();
      if (!isBytes(bytes)) throw new TypeError("Byte source returned a non-byte extent.");
      const view = toView(bytes);
      if (view.byteLength !== length) {
        throw new TypeError("Byte source returned a different extent than requested.");
      }
      return view;
    },
  };
}

/**
 * Reads a `Blob` or `File` as a {@link ByteSource}, the random-access input of every reader in this package.
 *
 * A `Blob` cannot change after it is made, so the source reports `stability: "immutable"` and readers can index it
 * once and read members later without a stability option. Each `read` slices only the requested range, so opening a
 * 4 GiB archive reads its directory, not the whole file. The source borrows the blob; it holds no other resource and
 * needs no disposal.
 *
 * `identity` is your own name for the content, such as a digest or a version ID. Resumable transfers compare it to
 * decide whether a saved checkpoint still matches the same bytes. The source does not check it, so pass a value that
 * changes when the content changes.
 *
 * @example Index a ZIP file that the user selected.
 * ```ts
 * import { openZip } from "@okikio/opfs/archive/zip";
 * import { createBlobSource } from "@okikio/opfs/source";
 *
 * const zip = await openZip(createBlobSource(file));
 * console.log(zip.entries.map((entry) => entry.name));
 * ```
 */
export function createBlobSource(blob: Blob, options: { readonly identity?: string } = {}): ByteSource {
  const { size } = blob;
  assertInteger(size, "size");
  return {
    size,
    ...(options.identity === undefined ? {} : { identity: options.identity }),
    stability: "immutable",
    async read(offset, length, { signal } = {}) {
      signal?.throwIfAborted();
      assertExtent(size, offset, length);
      const bytes = new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
      signal?.throwIfAborted();
      return bytes;
    },
  };
}

/**
 * Reads bytes that are already in memory as a {@link ByteSource}.
 *
 * The function copies `bytes` first. A reader can keep an index of offsets and read members later, so a source that
 * changed under it would return different bytes for the same entry. After the copy, a change to your array cannot
 * reach the source. The copy costs one allocation of `bytes.byteLength`; use {@link createBlobSource} when you
 * already have a `Blob` and want no copy.
 *
 * @example Read a small TAR that a test builds in memory.
 * ```ts
 * import { openTar } from "@okikio/opfs/archive/tar";
 * import { createByteSource } from "@okikio/opfs/source";
 *
 * const tar = await openTar(createByteSource(bytes));
 * const first = await tar.read(tar.entries[0]!.id);
 * ```
 */
export function createByteSource(bytes: Uint8Array, options: { readonly identity?: string } = {}): ByteSource {
  return createBlobSource(new Blob([new Uint8Array(bytes)]), options);
}

/** The read-only object contract needed by a source. Clients and drivers need not share limit metadata. */
export type ObjectSourceBackendType = Pick<ObjectBackend, "identity" | "head" | "get"> & {
  readonly capabilities: Pick<ObjectBackend["capabilities"], "rangeRead">;
};

/**
 * Options for {@link openObjectSource}, which reads one remote object as a {@link ByteSource}.
 *
 * Each range read allocates at most `maxReadBytes` (default 8 MiB). The source reads one exact version: it needs a
 * backend that holds revision conditions, or `assumeStable` when you can promise the object does not change.
 * `assumeStable` is your claim, not evidence; the source reports it as caller-asserted. Give `namespace` when the
 * backend has no identity of its own, so sources from two services or buckets are never confused.
 */
export interface ObjectSourceOptionsType extends SourceReadOptionsType {
  /** Explicit namespace identity for a backend that cannot supply one. Must distinguish services and buckets. */
  readonly namespace?: string;
  /** Maximum allocation per range request. Defaults to 8 MiB. */
  readonly maxReadBytes?: number;
  /** Only use when the caller can guarantee no mutation; evidence stays caller-asserted. */
  readonly assumeStable?: boolean;
}

/** Validates an exact body while retaining at most the admitted output allocation.
 * Oversized or short transport bodies fail. Cancellation retires this owned
 * response reader; it does not close the borrowed object client.
 */
async function exactBytes(
  stream: ReadableStream<Uint8Array>,
  length: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const output = new Uint8Array(length);
  let at = 0;
  let finished = false;
  let cancel: Promise<void> | undefined;
  const failures: unknown[] = [];
  const abort = () => {
    cancel = reader.cancel(signal?.reason);
    void cancel.catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    while (true) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      if (!isBytes(chunk.value)) throw new TypeError("Object range response returned a non-byte chunk.");
      const bytes = toView(chunk.value);
      if (bytes.byteLength > length - at) {
        throw new RangeError("Object range response exceeded its admitted extent.");
      }
      output.set(bytes, at);
      at += bytes.byteLength;
    }
    if (at !== length) throw new RangeError("Object range response was truncated.");
    finished = true;
    return output;
  } catch (reason) {
    failures.push(reason);
    throw reason;
  } finally {
    signal?.removeEventListener("abort", abort);
    await close([
      async () => {
        if (cancel !== undefined) await cancel;
        else if (!finished) await reader.cancel();
      },
      () => reader.releaseLock(),
    ], failures);
  }
}

/** Opens a revision-bound view without downloading the object.
 *
 * The backend must enforce revision conditions and honor exact byte ranges.
 * Weak ETags and bare URLs cannot establish provider snapshot evidence. A
 * caller assertion is explicitly weaker and must not be used to certify it.
 */
export async function openObjectSource(
  backend: ObjectSourceBackendType,
  key: string,
  options: ObjectSourceOptionsType = {},
): Promise<ByteSource> {
  const { signal, assumeStable = false, maxReadBytes = 8 * 1024 * 1024, namespace = backend.identity } = options;
  if (namespace !== undefined && namespace.length === 0) {
    throw new TypeError("Object namespace identity cannot be empty.");
  }
  assertInteger(maxReadBytes, "maxReadBytes");
  if (maxReadBytes === 0) throw new RangeError("maxReadBytes must be positive.");
  signal?.throwIfAborted();
  if (!backend.capabilities.rangeRead) throw new TypeError("Object backend does not support range reads.");
  const stat = await backend.head(key, signal === undefined ? {} : { signal });
  signal?.throwIfAborted();
  if (stat === null) throw new Error("Object source does not exist.");
  assertInteger(stat.size, "size");
  // Only one strong opaque tag binds a representation. '*' tests existence and
  // a comma-separated list permits several versions; neither is a snapshot.
  const strongETag = (value: string) => /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value);
  const revision: RevisionType | undefined = stat.revision === undefined
    ? stat.etag === undefined || !strongETag(stat.etag) ? undefined : { kind: "etag", value: stat.etag }
    : { ...stat.revision };
  if (
    revision !== undefined && (revision.value.length === 0 ||
      !["etag", "generation", "version"].includes(revision.kind) ||
      (revision.kind === "etag" && !strongETag(revision.value)) ||
      (revision.kind === "generation" && !/^[1-9]\d*$/.test(revision.value)))
  ) {
    throw new TypeError("Object source returned an invalid or weak revision.");
  }
  if (revision === undefined && !assumeStable) throw new TypeError("Object source has no enforceable revision.");
  const size = stat.size;
  const identity = namespace === undefined ? undefined : JSON.stringify([namespace, key, revision ?? null, size]);
  return {
    size,
    ...(identity === undefined ? {} : { identity }),
    stability: revision === undefined ? "caller" : "provider",
    async read(offset, length, { signal: readSignal } = {}) {
      readSignal?.throwIfAborted();
      assertExtent(size, offset, length);
      if (length > maxReadBytes) throw new RangeError("Object source maxReadBytes exceeded.");
      if (length === 0) return new Uint8Array();
      const stream = await backend.get(key, {
        at: offset,
        length,
        ...(revision === undefined ? {} : { revision }),
        ...(readSignal === undefined ? {} : { signal: readSignal }),
      });
      return await exactBytes(stream, length, readSignal);
    },
  };
}
