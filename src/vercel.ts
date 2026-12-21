/** Bounded public-store compatibility with Vercel Blob SDK 2.8.2 API13 wire behavior. @module */
import { close } from "./close.ts";
import { isBytes, toView } from "./bytes.ts";
import type { FetchType } from "./client/request.ts";
export type { FetchType } from "./client/request.ts";

/** Fixed compatibility admission; it does not describe a stable public REST standard. */
export const VERCEL_PROFILE = "vercel-blob-2.8.2-public-api13-v1";
/** Explicit borrowed authority and per-operation work allowances; construction performs no I/O. */
export interface VercelOptionsType {
  /** Selects the pinned Vercel Blob compatibility profile before any request. */
  readonly profile: typeof VERCEL_PROFILE;
  /** Must honor AbortSignal, settle after abort and avoid hidden retries. */
  readonly fetch: FetchType;
  /** Exact account API endpoint, including /api/blob, without query or fragment. */
  readonly api: string;
  /** Explicit store identity; the token does not supply it implicitly. */
  readonly store: string;
  /** Visible-ASCII account bearer; sent only to this account API endpoint and its /delete child. */
  readonly token: string;
  /** Literal synchronous true permits this exact canonical public GET URL. Never grants bearer transmission. */
  readonly authorizeContentURL: (url: string) => boolean;
  /** Explicit local-fixture allowance; content approval is still required. Default false. */
  readonly allowHttp?: boolean;
  /** Default 1 MiB of PUT bytes or a complete GET snapshot. */
  readonly maxBytes?: number;
  /** Default 64 KiB of one control response. */
  readonly maxJsonBytes?: number;
  /** Default 32 KiB of response header names and values. */
  readonly maxHeaderBytes?: number;
  /** Default 64 KiB per response chunk, independently of total bytes. */
  readonly maxChunkBytes?: number;
  /** Default 1,000 blobs in one expanded list page. */
  readonly maxEntries?: number;
  /** Default 2 MiB of cumulative observed response bytes per operation. */
  readonly maxResponseBytes?: number;
  /** Default one actual Fetch invocation per operation. No retry occurs. */
  readonly maxRequests?: number;
  /** Default 65,536 read attempts, including empty chunks and EOF. */
  readonly maxReadSteps?: number;
  /** Default 30 seconds. Retirement is joined, so a noncooperative transport can exceed this deadline. */
  readonly timeoutMs?: number;
}
/** Each invocation borrows cancellation and owns its acquired response until retirement settles. */
export interface VercelOperationType {
  /** Cancels this call and lets it retire any acquired response. */
  readonly signal?: AbortSignal;
}
/** Cache validation does not establish a revision guard or permit partial responses. */
export interface VercelGetOptionsType extends VercelOperationType {
  /** Pass an observed ETag to revalidate a cached complete response. */
  readonly etag?: string;
}
/** Native overwrite intent; absence means create-only in this profile. */
export type VercelConditionType = { readonly kind: "new" } | { readonly kind: "match"; readonly etag: string };
/** Metadata upload, random suffixes and implicit overwrite are outside this profile. */
export interface VercelPutOptionsType extends VercelOperationType {
  /** Content type for the uploaded object. */
  readonly contentType: string;
  /** Create by default, or replace only when the supplied ETag still matches. */
  readonly condition?: VercelConditionType;
}
/** One native expanded page; cursor remains opaque and no further page is fetched automatically. */
export interface VercelListOptionsType extends VercelOperationType {
  /** Return only pathnames starting with this prefix. */
  readonly prefix?: string;
  /** Opaque continuation value returned by list. */
  readonly cursor?: string;
  /** Maximum number of entries requested from the provider in this call. */
  readonly limit?: number;
}
/** Actual observed transport work, not provider-internal work or heap accounting. */
export interface VercelWorkType {
  /** Count of actual calls to the supplied fetch implementation. */
  readonly requests: number;
  /** Response bytes observed by the client during this call. */
  readonly responseBytes: number;
  /** Number of response stream reads attempted. */
  readonly readSteps: number;
}
/** Detached provider observations. PUT does not report size; head/list can report it separately. */
export interface VercelBlobType {
  /** Object pathname within the named store. */
  readonly pathname: string;
  /** Provider-reported public content URL. */
  readonly url: string;
  /** Provider-reported download URL. */
  readonly downloadUrl: string;
  /** Revision validator reported by the provider when available. */
  readonly etag?: string;
  /** Object byte length when the response includes it. */
  readonly size?: number;
  /** Content type reported by head or list when present. */
  readonly contentType?: string;
  /** Content disposition reported by the provider when present. */
  readonly contentDisposition?: string;
  /** Upload timestamp reported by the provider when present. */
  readonly uploadedAt?: string;
}
/** A final admitted API status survives a subsequent malformed body, cancellation or retirement failure. */
export interface VercelReceiptType {
  /** The mutation acknowledged by the store. */
  readonly operation: "put" | "delete";
  /** Pathname submitted with the mutation. */
  readonly pathname: string;
  /** An admitted successful status from the account endpoint. */
  readonly status: 200;
  /** Transport work recorded by the client before completion. */
  readonly work: VercelWorkType;
}
/** PUT returns native identity observations after the response has retired. */
export interface VercelPutType extends VercelReceiptType {
  /** Discriminator for an acknowledged PUT. */
  readonly operation: "put";
  /** Detached object identity and provider metadata from the acknowledgement. */
  readonly blob: VercelBlobType;
}
/** Deletion acknowledgement does not prove lasting absence or name a deleted revision. */
export interface VercelDeleteType extends VercelReceiptType {
  /** Discriminator for an acknowledged deletion. */
  readonly operation: "delete";
}
/** Current object metadata or an absent result, with the work spent obtaining it. */
export type VercelHeadType =
  | { readonly state: "absent"; readonly work: VercelWorkType }
  | { readonly state: "present"; readonly blob: VercelBlobType; readonly work: VercelWorkType };
/** A complete owned byte snapshot, an absent result, or a cache revalidation result. */
export type VercelGetType =
  | { readonly state: "absent" | "not-modified"; readonly work: VercelWorkType }
  | {
    readonly state: "present";
    readonly bytes: Uint8Array;
    readonly etag?: string;
    readonly contentType?: string;
    readonly work: VercelWorkType;
  };
/** One expanded list response with optional continuation and transport accounting. */
export interface VercelListType {
  /** Objects returned in this page. */
  readonly blobs: readonly VercelBlobType[];
  /** Reports whether the provider has another page. */
  readonly hasMore: boolean;
  /** Continuation for the next call when the provider returned one. */
  readonly cursor?: string;
  /** Transport work attributed to this page. */
  readonly work: VercelWorkType;
}
/** Redacted admission failure; response bodies, bearer values and capability queries are never included. */
export class VercelError extends Error {
  /** Classifies a transport, response, budget, or capability failure. */
  readonly code: "http" | "invalid-response" | "budget-exceeded" | "capability-refused";
  /** Identifies whether the control API or the data fetch failed. */
  readonly phase: "api" | "data";
  /** HTTP response code when one was observed. */
  readonly status: number | undefined;
  /** Records the failure category without including credentials or response text. */
  constructor(code: VercelError["code"], phase: "api" | "data", status?: number) {
    super(`Vercel ${phase} request failed (${code}).`);
    this.name = "VercelError";
    this.code = code;
    this.phase = phase;
    this.status = status;
  }
}
/** Dispatch without an admitted completion is uncertain even for a returned HTTP error. Reconcile before retrying. */
export class VercelPublicationError extends Error {
  /** The caller must reconcile the pathname before repeating the mutation. */
  readonly outcome = "unknown";
  /** The attempted mutation. */
  readonly operation: "put" | "delete";
  /** Object pathname to reconcile. */
  readonly pathname: string;
  /** Records an operation whose final outcome is unknown and retains the original cause. */
  constructor(operation: "put" | "delete", pathname: string, cause: unknown) {
    super("Vercel mutation outcome is unknown; reconcile the pathname before retrying.", { cause });
    this.name = "VercelPublicationError";
    this.operation = operation;
    this.pathname = pathname;
  }
}
/** A later failure does not revoke the already observed successful mutation status. */
export class VercelCompletionError extends Error {
  /** The admitted acknowledgement that survived the later failure. */
  readonly receipt: VercelReceiptType;
  /** Preserves the acknowledgement alongside the response or retirement failure. */
  constructor(receipt: VercelReceiptType, cause: unknown) {
    super("Vercel acknowledged the mutation before response completion or retirement failed.", { cause });
    this.name = "VercelCompletionError";
    this.receipt = receipt;
  }
}
interface PolicyType {
  bytes: number;
  json: number;
  headers: number;
  chunk: number;
  entries: number;
  response: number;
  requests: number;
  reads: number;
  timeout: number;
}
function fail(code: VercelError["code"], phase: "api" | "data", status?: number): never {
  throw new VercelError(code, phase, status);
}
/** Frozen ASCII identity avoids implicit normalization and ambiguous URL-path interpretation. */
function pathname(value: string): string {
  if (
    typeof value !== "string" || value.length > 950 ||
    !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/.test(value)
  ) {
    throw new TypeError("Vercel pathname is outside the qualified ASCII segment profile.");
  }
  return value;
}
function text(value: string, maximum: number): string {
  // deno-lint-ignore no-control-regex -- Reject ASCII control characters on the wire.
  if (typeof value !== "string" || value.length > maximum || !value.isWellFormed() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new TypeError("Vercel text must be bounded well-formed text without controls.");
  }
  return value;
}
function etag(value: string): string {
  text(value, 4096);
  if (!value) throw new TypeError("Vercel ETag must not be empty.");
  return value;
}
/** Canonical spelling is required before approval; never silently change an approved URL's meaning. */
function address(value: string, allowHttp: boolean): string {
  text(value, 16384);
  const url = new URL(value);
  if (
    url.href !== value || /\s/.test(value) || url.username || url.password || url.hash ||
    (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:"))
  ) throw new TypeError("Vercel URL is not admitted.");
  return value;
}
function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail("invalid-response", "api");
  return value as Record<string, unknown>;
}
/** Strict UTF-8 and bounded structural work supplement the serialized JSON byte ceiling. */
function json(bytes: Uint8Array): unknown {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    fail("invalid-response", "api");
  }
  let nodes = 0;
  const visit = (item: unknown, depth: number): void => {
    if (++nodes > 8192 || depth > 16) fail("budget-exceeded", "api");
    if (typeof item === "number" && !Number.isFinite(item)) fail("invalid-response", "api");
    if (Array.isArray(item)) { for (const child of item) visit(child, depth + 1); }
    else if (item !== null && typeof item === "object") {
      for (const child of Object.values(item)) visit(child, depth + 1);
    }
  };
  visit(value, 0);
  return value;
}
/** One operation owns its deadline, response bodies and finite request/byte ledger. */
class Operation {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #parent: AbortSignal | undefined;
  readonly #abort: () => void;
  readonly #policy: PolicyType;
  readonly #fetch: FetchType;
  #requests = 0;
  #bytes = 0;
  #reads = 0;
  /** Set at Fetch dispatch, when a missing reply can no longer establish that no mutation occurred. */
  mutation: { operation: "put" | "delete"; pathname: string } | undefined;
  /** An admitted final status survives later response admission, abort or retirement failures. */
  receipt: VercelReceiptType | undefined;
  constructor(fetch: FetchType, policy: PolicyType, signal?: AbortSignal) {
    this.#fetch = fetch;
    this.#policy = policy;
    this.#parent = signal;
    this.#abort = () => this.controller.abort(signal?.reason);
    signal?.throwIfAborted();
    signal?.addEventListener("abort", this.#abort, { once: true });
    this.#timer = setTimeout(
      () => this.controller.abort(new DOMException("Vercel operation deadline exceeded.", "TimeoutError")),
      policy.timeout,
    );
  }
  work(): VercelWorkType {
    return { requests: this.#requests, responseBytes: this.#bytes, readSteps: this.#reads };
  }
  close(): void {
    clearTimeout(this.#timer);
    this.#parent?.removeEventListener("abort", this.#abort);
  }
  async send(
    url: string,
    method: string,
    headers: Headers,
    phase: "api" | "data",
    body?: Uint8Array<ArrayBuffer>,
    mutation?: { operation: "put" | "delete"; pathname: string },
  ): Promise<Response> {
    this.signal.throwIfAborted();
    if (this.#requests >= this.#policy.requests) fail("budget-exceeded", phase);
    this.#requests++;
    if (mutation) this.mutation = mutation;
    // The supplied Fetch is the dispatch boundary. Hidden retries violate its contract.
    return await this.#fetch(url, {
      method,
      headers,
      redirect: "error",
      credentials: "omit",
      signal: this.signal,
      ...(body === undefined ? {} : { body }),
    });
  }
  headers(response: Response, phase: "api" | "data"): void {
    if (response.redirected) fail("invalid-response", phase, response.status);
    let length = 0;
    for (const [name, value] of response.headers) {
      length += new TextEncoder().encode(name).length + new TextEncoder().encode(value).length;
      if (length > this.#policy.headers) fail("budget-exceeded", phase, response.status);
    }
  }
  /**
   * Copy one bounded body and retire its reader before returning or rejecting.
   *
   * Read attempts share the operation ledger, so tiny and empty chunks cannot evade work admission. Growth retains
   * one accumulator instead of one object per chunk. A terminal source error is already observed; cancel only when
   * retirement still owns an active read, then preserve independent cancellation/release failures beside the primary.
   */
  async read(response: Response, maximum: number, phase: "api" | "data"): Promise<Uint8Array<ArrayBuffer>> {
    if (response.body === null) {
      this.signal.throwIfAborted();
      return new Uint8Array();
    }
    const reader = response.body.getReader();
    let output: Uint8Array<ArrayBuffer> = new Uint8Array();
    let length = 0, done = false, terminal = false, canceled: Promise<void> | undefined;
    const cancel = (reason?: unknown): Promise<void> => {
      canceled ??= Promise.resolve().then(() => reader.cancel(reason));
      void canceled.catch(() => {});
      return canceled;
    };
    const abort = (): void => {
      void cancel(this.signal.reason);
    };
    this.signal.addEventListener("abort", abort, { once: true });
    const failures: unknown[] = [];
    try {
      let empty = 0;
      while (true) {
        this.signal.throwIfAborted();
        if (this.#reads >= this.#policy.reads) fail("budget-exceeded", phase);
        this.#reads++;
        let item: ReadableStreamReadResult<Uint8Array>;
        try {
          item = await reader.read();
        } catch (error) {
          terminal = true;
          throw error;
        }
        this.signal.throwIfAborted();
        if (item.done) {
          done = true;
          break;
        }
        if (!isBytes(item.value)) fail("invalid-response", phase);
        const bytes = toView(item.value);
        if (bytes.length === 0 && ++empty > 16) fail("budget-exceeded", phase);
        if (bytes.length !== 0) empty = 0;
        const refused = bytes.length > this.#policy.chunk || bytes.length > maximum - length ||
          bytes.length > this.#policy.response - this.#bytes;
        this.#bytes += bytes.length;
        if (refused) fail("budget-exceeded", phase);
        if (bytes.length === 0) continue;
        const needed = length + bytes.length;
        if (needed > output.length) {
          const doubled = output.length > maximum - output.length ? maximum : output.length * 2;
          const capacity = Math.min(maximum, Math.max(needed, doubled));
          const grown = new Uint8Array(capacity);
          grown.set(output);
          output = grown;
        }
        output.set(bytes, length);
        length = needed;
      }
    } catch (error) {
      failures.push(error);
    } finally {
      this.signal.removeEventListener("abort", abort);
      await close(
        [...(canceled || !done && !terminal ? [() => cancel(failures[0])] : []), () => reader.releaseLock()],
        failures,
      );
    }
    return length === output.length ? output : output.slice(0, length);
  }
  /** Retire an untouched body when status/header admission fails before read() can take ownership. */
  async response<T>(response: Response, action: () => Promise<T>): Promise<T> {
    const failures: unknown[] = [];
    try {
      return await action();
    } catch (error) {
      failures.push(error);
      throw error;
    } finally {
      if (response.body !== null && !response.body.locked && !response.bodyUsed) {
        await close([() => response.body!.cancel(failures[0])], failures);
      }
    }
  }
}

/** Public, bounded object operations over an explicitly authorized Vercel store. */
export interface VercelClient {
  /** Uploads a bounded complete object with the requested publication condition. */
  put(path: string, bytes: Uint8Array, options: VercelPutOptionsType): Promise<VercelPutType>;
  /** Returns provider metadata for the explicitly authorized object URL. */
  head(url: string, options?: VercelOperationType): Promise<VercelHeadType>;
  /** Reads a bounded complete response for the explicitly authorized object URL. */
  get(url: string, options?: VercelGetOptionsType): Promise<VercelGetType>;
  /** Reads a single page. Pass its returned cursor to request another page. */
  list(options?: VercelListOptionsType): Promise<VercelListType>;
  /** Requests deletion of the identified object and returns the acknowledgement. */
  delete(
    path: string,
    url: string,
    options?: VercelOperationType & { readonly etag?: string },
  ): Promise<VercelDeleteType>;
}

function limit(value: number | undefined, fallback: number, maximum = 0x7fffffff): number {
  const count = value ?? fallback;
  if (!Number.isSafeInteger(count) || count < 1 || count > maximum) throw new RangeError("Invalid Vercel work limit.");
  return count;
}

/** Response fields are detached and validated before becoming application-visible observations. */
function blob(value: unknown, allowHttp: boolean): VercelBlobType {
  const fields = object(value);
  const size = fields.size;
  if (size !== undefined && (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)) {
    fail("invalid-response", "api");
  }
  const field = (name: string): string => {
    const value = fields[name];
    if (typeof value !== "string") fail("invalid-response", "api");
    return value;
  };
  try {
    return {
      pathname: pathname(field("pathname")),
      url: address(field("url"), allowHttp),
      downloadUrl: address(field("downloadUrl"), allowHttp),
      ...(size === undefined ? {} : { size }),
      ...(fields.etag === undefined ? {} : { etag: etag(field("etag")) }),
      ...(fields.contentType === undefined ? {} : { contentType: text(field("contentType"), 4096) }),
      ...(fields.contentDisposition === undefined
        ? {}
        : { contentDisposition: text(field("contentDisposition"), 4096) }),
      ...(fields.uploadedAt === undefined ? {} : { uploadedAt: text(field("uploadedAt"), 256) }),
    };
  } catch {
    return fail("invalid-response", "api");
  }
}

/** Construct without opening a connection. Account credentials stay on the exact configured API. */
export function createVercelClient(options: VercelOptionsType): VercelClient {
  const { profile, fetch, authorizeContentURL, store, token } = options;
  const allowHttp = options.allowHttp === true;
  const api = address(options.api, allowHttp);
  if (
    profile !== VERCEL_PROFILE || typeof fetch !== "function" || typeof authorizeContentURL !== "function" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(store) || typeof token !== "string" || token.length > 4096 ||
    !/^[!-~]+$/.test(token) || new URL(api).search || !api.endsWith("/api/blob")
  ) throw new TypeError("Invalid Vercel public-store connection.");
  const policy: PolicyType = {
    bytes: limit(options.maxBytes, 1048576),
    json: limit(options.maxJsonBytes, 65536),
    headers: limit(options.maxHeaderBytes, 32768),
    chunk: limit(options.maxChunkBytes, 65536),
    entries: limit(options.maxEntries, 1000),
    response: limit(options.maxResponseBytes, 2097152),
    requests: limit(options.maxRequests, 1),
    reads: limit(options.maxReadSteps, 65536),
    timeout: limit(options.timeoutMs, 30000),
  };
  const account = (): Headers =>
    new Headers({
      authorization: "Bearer " + token,
      "x-api-version": "13",
      "x-vercel-blob-store-id": store,
      "x-api-blob-request-id": store + ":" + Date.now() + ":" + crypto.randomUUID(),
      "x-api-blob-request-attempt": "0",
    });
  const content = (input: string): string => {
    const url = address(input, allowHttp);
    if (authorizeContentURL(url) !== true) fail("capability-refused", "data");
    return url;
  };
  const run = async <T>(signal: AbortSignal | undefined, action: (op: Operation) => Promise<T>): Promise<T> => {
    const op = new Operation(fetch, policy, signal);
    try {
      return await action(op);
    } catch (cause) {
      if (op.receipt) throw new VercelCompletionError({ ...op.receipt, work: op.work() }, cause);
      if (op.mutation) throw new VercelPublicationError(op.mutation.operation, op.mutation.pathname, cause);
      throw cause;
    } finally {
      op.close();
    }
  };
  const status = (response: Response, phase: "api" | "data"): void => {
    if (response.status !== 200) fail("http", phase, response.status);
  };
  const acknowledge = (
    op: Operation,
    response: Response,
    operation: "put" | "delete",
    pathname: string,
  ): VercelReceiptType => {
    if (response.redirected) fail("invalid-response", "api", response.status);
    status(response, "api");
    return op.receipt = { operation, pathname, status: 200, work: op.work() };
  };
  return {
    async put(input, bytes, settings) {
      const path = pathname(input);
      if (!isBytes(bytes) || bytes.byteLength > policy.bytes) fail("budget-exceeded", "api");
      const body = new Uint8Array(toView(bytes));
      const { contentType, condition, signal } = settings;
      const headers = account();
      headers.set("x-content-type", text(contentType, 4096));
      headers.set("content-type", contentType);
      headers.set("x-vercel-blob-access", "public");
      headers.set("x-add-random-suffix", "0");
      if (condition && condition.kind !== "new" && condition.kind !== "match") {
        throw new TypeError("Invalid write condition.");
      }
      const match = condition?.kind === "match";
      headers.set("x-allow-overwrite", match ? "1" : "0");
      if (match) headers.set("x-if-match", etag(condition.etag));
      const url = new URL(api + "/");
      url.searchParams.set("pathname", path);
      return await run(signal, async (op) => {
        const response = await op.send(url.href, "PUT", headers, "api", body, { operation: "put", pathname: path });
        return await op.response(response, async () => {
          const receipt = acknowledge(op, response, "put", path);
          op.headers(response, "api");
          const result = blob(json(await op.read(response, policy.json, "api")), allowHttp);
          if (result.pathname !== path || result.size !== undefined) fail("invalid-response", "api");
          return { ...receipt, operation: "put", blob: result, work: op.work() };
        });
      });
    },
    async head(input, { signal } = {}) {
      signal?.throwIfAborted();
      const url = new URL(api);
      url.searchParams.set("url", content(input));
      return await run(signal, async (op) => {
        const response = await op.send(url.href, "GET", account(), "api");
        return await op.response(response, async () => {
          op.headers(response, "api");
          op.signal.throwIfAborted();
          if (response.status === 404) return { state: "absent", work: op.work() };
          status(response, "api");
          const result = blob(json(await op.read(response, policy.json, "api")), allowHttp);
          if (result.url !== input) fail("invalid-response", "api");
          return { state: "present", blob: result, work: op.work() };
        });
      });
    },
    async get(input, { signal, etag: revision } = {}) {
      signal?.throwIfAborted();
      const url = content(input);
      const headers = new Headers();
      if (revision !== undefined) headers.set("if-none-match", etag(revision));
      return await run(signal, async (op) => {
        const response = await op.send(url, "GET", headers, "data");
        return await op.response(response, async () => {
          op.headers(response, "data");
          op.signal.throwIfAborted();
          if (response.status === 404) return { state: "absent", work: op.work() };
          if (response.status === 304 && revision !== undefined) return { state: "not-modified", work: op.work() };
          status(response, "data");
          if (response.headers.has("content-range")) fail("invalid-response", "data");
          const bytes = await op.read(response, policy.bytes, "data");
          const tag = response.headers.get("etag"), kind = response.headers.get("content-type");
          return {
            state: "present",
            bytes,
            ...(tag === null ? {} : { etag: etag(tag) }),
            ...(kind === null ? {} : { contentType: text(kind, 4096) }),
            work: op.work(),
          };
        });
      });
    },
    async list({ signal, prefix, cursor, limit: requested } = {}) {
      const url = new URL(api);
      const count = limit(requested, Math.min(100, policy.entries), policy.entries);
      url.searchParams.set("limit", String(count));
      if (prefix !== undefined) url.searchParams.set("prefix", text(prefix, 950));
      if (cursor !== undefined) url.searchParams.set("cursor", text(cursor, 4096));
      return await run(signal, async (op) => {
        const response = await op.send(url.href, "GET", account(), "api");
        return await op.response(response, async () => {
          op.headers(response, "api");
          status(response, "api");
          const page = object(json(await op.read(response, policy.json, "api")));
          if (!Array.isArray(page.blobs) || page.blobs.length > count || typeof page.hasMore !== "boolean") {
            fail("invalid-response", "api");
          }
          const next = page.cursor;
          if (
            (next !== undefined && (typeof next !== "string" || !next)) ||
            (page.hasMore && (next === undefined || next === cursor))
          ) {
            fail("invalid-response", "api");
          }
          return {
            blobs: page.blobs.map((item) => blob(item, allowHttp)),
            hasMore: page.hasMore,
            ...(next === undefined ? {} : { cursor: text(next, 4096) }),
            work: op.work(),
          };
        });
      });
    },
    async delete(inputPath, input, { signal, etag: revision } = {}) {
      signal?.throwIfAborted();
      const url = content(input);
      const path = pathname(inputPath);
      const headers = account();
      headers.set("content-type", "application/json");
      if (revision !== undefined) headers.set("x-if-match", etag(revision));
      const body = new TextEncoder().encode(JSON.stringify({ urls: [url] }));
      return await run(signal, async (op) => {
        const response = await op.send(api + "/delete", "POST", headers, "api", body, {
          operation: "delete",
          pathname: path,
        });
        return await op.response(response, async () => {
          const receipt = acknowledge(op, response, "delete", path);
          op.headers(response, "api");
          await op.read(response, policy.json, "api");
          return { ...receipt, operation: "delete", work: op.work() };
        });
      });
    },
  };
}
