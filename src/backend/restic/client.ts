/** Opaque restic REST repository objects, without backup decryption, locking or restore semantics. @module */
import { checkInteger } from "../../integer.ts";
import { parseJson } from "../../json.ts";
import { exactLength } from "../../client/body.ts";
import { z } from "zod";
import { isBytes, toRequestBytes, toView } from "../../bytes.ts";
import { close } from "../../close.ts";
import { assertRangeResponse, resolveRange } from "../../client/range.ts";
import { RequestMetrics, sendRequest } from "../../client/request.ts";
import type { FetchType, RequestPolicyType } from "../../client/request.ts";
import { readResponse } from "../../client/response.ts";
import { collectBytes } from "../../stream/mod.ts";
import type {
  ResticClientOptionsType,
  ResticDownloadType,
  ResticEntryType,
  ResticKindType,
  ResticObjectType,
  ResticStatType,
} from "./types.ts";
import { ResticError, ResticPublicationError } from "./error.ts";

/** Local per-operation ceiling, independent of the server's repository quota or pack-size policy. */
export const RESTIC_BUFFER_BYTES = 64 * 1024 * 1024;
/** Native named object classes. Config is a separate unhashed locator. */
export const ResticKindSchema: z.ZodEnum<
  { data: "data"; keys: "keys"; locks: "locks"; snapshots: "snapshots"; index: "index" }
> = z.enum(["data", "keys", "locks", "snapshots", "index"]);
/** Runtime grammar for one opaque repository object; abbreviated IDs are outside this wire profile. */
export const ResticObjectSchema: z.ZodUnion<
  readonly [
    z.ZodObject<{ kind: z.ZodLiteral<"config"> }, z.core.$strict>,
    z.ZodObject<{ kind: typeof ResticKindSchema; id: z.ZodString }, z.core.$strict>,
  ]
> = z.union([
  z.object({ kind: z.literal("config") }).strict(),
  z.object({ kind: ResticKindSchema, id: z.string().regex(/^[0-9a-f]{64}$/u) }).strict(),
]);

/** Sanitize schema diagnostics so foreign locator input is never echoed by a library-owned error. */
function locator(value: unknown): ResticObjectType {
  const parsed = ResticObjectSchema.safeParse(value);
  if (!parsed.success) throw new TypeError("Invalid restic REST object locator.");
  return Object.freeze(parsed.data);
}
/** Native Content-Length, required by this selected exact-byte profile. */
function length(response: Response): number {
  const raw = response.headers.get("content-length");
  if (raw === null || !/^(0|[1-9][0-9]{0,15})$/u.test(raw)) {
    throw new TypeError("Restic REST requires a safe Content-Length.");
  }
  return checkInteger(Number(raw), "Restic REST size");
}
/**
 * Reads a REST V2 listing: an array of `{ "name": <64 hex>, "size": <integer> }`.
 *
 * {@link parseJson} refuses repeated keys and sizes longer than 16 digits
 * before any number is converted, and its token limit stops a listing with
 * more than `maximum` entries early. Each entry must then have exactly these
 * two fields, and an ID may appear once, so a server cannot report two sizes
 * for one object.
 */
function listing(text: string, maximum: number): readonly ResticEntryType[] {
  const parsed = parseJson(text, {
    label: "restic REST V2 listing",
    maxDepth: 2,
    // The array, then per entry: the object, two keys and two values.
    maxTokens: 1 + 5 * maximum,
    maxScalar: 16,
    reserved: () => false,
    number: (raw, path) =>
      path.length === 2 && path[1] === "size" && /^(?:0|[1-9][0-9]{0,15})$/.test(raw)
        ? checkInteger(Number(raw), "Restic REST size")
        : undefined,
    error: (kind) =>
      kind === "limit" || kind === "length"
        ? new RangeError("Restic REST listing exceeds its entry budget.")
        : new TypeError("Invalid restic REST V2 listing."),
  });
  if (!Array.isArray(parsed)) throw new TypeError("Invalid restic REST V2 listing.");
  const entries: ResticEntryType[] = [], seen = new Set<string>();
  for (const entry of parsed as unknown[]) {
    if (entries.length >= maximum) throw new RangeError("Restic REST listing exceeds its entry budget.");
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new TypeError("Invalid restic REST V2 listing.");
    }
    const fields = entry as Record<string, unknown>;
    const keys = Object.keys(fields);
    if (keys.length !== 2 || !Object.hasOwn(fields, "name") || !Object.hasOwn(fields, "size")) {
      throw new TypeError("Unsupported restic REST V2 listing field.");
    }
    const { name, size } = fields;
    if (typeof name !== "string" || !/^[0-9a-f]{64}$/.test(name) || typeof size !== "number") {
      throw new TypeError("Unsupported restic REST V2 listing field.");
    }
    if (seen.has(name)) throw new TypeError("Ambiguous restic REST listing entry.");
    seen.add(name);
    entries.push(Object.freeze({ id: name, size }));
  }
  return Object.freeze(entries);
}

/** Native opaque object storage. The caller owns repository initialization, maintenance locks and deletion policy. */
export class ResticClient {
  readonly #endpoint: URL;
  readonly #fetch: FetchType;
  readonly #credentials: ResticClientOptionsType["credentials"];
  /** Capture one bound authority before network awaits; mutating the borrowed object's method cannot replace it later. */
  readonly #digest: SubtleCrypto["digest"] | undefined;
  readonly #policy: RequestPolicyType | undefined;
  readonly #max: number;
  readonly #entries: number;
  readonly #metrics = new RequestMetrics();
  /**
   * Creates the client from `options`.
   * @param options Options that configure the client.
   */
  constructor(options: ResticClientOptionsType) {
    const raw = String(options.endpoint);
    if (raw.length > 8192 || /[^\u0021-\u007e]/u.test(raw) || raw.includes("\\") || /%(?:2e|2f|5c)/iu.test(raw)) {
      throw new TypeError("Invalid restic REST endpoint.");
    }
    let endpoint: URL;
    try {
      endpoint = new URL(raw);
    } catch {
      throw new TypeError("Invalid restic REST endpoint.");
    }
    if (
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !endpoint.pathname.endsWith("/") ||
      !(endpoint.protocol === "https:" || endpoint.protocol === "http:" && options.allowHttp === true) ||
      raw.split("/").some((part) => part === "." || part === "..") ||
      endpoint.pathname.split("/").some((part) =>
        ["data", "keys", "locks", "snapshots", "index", "config"].includes(decodeURIComponent(part))
      )
    ) {
      throw new TypeError(
        "Restic REST endpoint must name one explicit repository without URL credentials or reserved components.",
      );
    }
    this.#endpoint = endpoint;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#credentials = options.credentials;
    const subtle = options.subtle, digest = subtle?.digest;
    if (digest !== undefined && typeof digest !== "function") {
      throw new TypeError("Invalid restic REST digest capability.");
    }
    this.#digest = digest === undefined ? undefined : digest.bind(subtle);
    this.#policy = options.policy === undefined ? undefined : { ...options.policy };
    this.#max = checkInteger(options.maxBytes ?? 8 * 1024 * 1024, "Restic REST size", RESTIC_BUFFER_BYTES);
    this.#entries = checkInteger(options.maxEntries ?? 10000, "Restic REST size", 100000);
  }
  /** Construct only native typed routes; no remote action URL or redirect is admitted. */
  #url(object: ResticObjectType): URL {
    return new URL(object.kind === "config" ? "config" : `${object.kind}/${object.id}`, this.#endpoint);
  }
  /** API authentication is borrowed per operation and never rediscovered from the endpoint. */
  async #send(
    target: URL,
    method: string,
    signal?: AbortSignal,
    headers = new Headers(),
    body?: Uint8Array,
    dispatch?: () => void,
  ): Promise<Response> {
    signal?.throwIfAborted();
    return await sendRequest(async (attemptSignal) => {
      attemptSignal?.throwIfAborted();
      const authorization = await this.#credentials?.(new URL(target), attemptSignal);
      attemptSignal?.throwIfAborted();
      const admitted = new Headers(headers);
      admitted.set("accept", "application/vnd.x.restic.rest.v2");
      admitted.set("accept-encoding", "identity");
      if (authorization !== undefined) {
        if (
          typeof authorization !== "string" || authorization.length === 0 || authorization.length > 8192 ||
          /[^\u0020-\u007e]/u.test(authorization)
        ) throw new TypeError("Invalid restic REST Authorization header.");
        admitted.set("authorization", authorization);
      }
      return {
        input: target,
        init: {
          method,
          headers: admitted,
          redirect: "manual",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          ...(attemptSignal === undefined ? {} : { signal: attemptSignal }),
          ...(body === undefined ? {} : { body: toRequestBytes(body) }),
        },
      };
    }, {
      fetch: (input, init) => {
        dispatch?.();
        return this.#fetch(input, init);
      },
      metrics: this.#metrics,
      replayable: false,
      ...(signal === undefined ? {} : { signal }),
      ...(this.#policy === undefined ? {} : { policy: this.#policy }),
    });
  }
  /** Conservatively retain uncertain dispatched writes, including a failed body release after an accepted status. */
  async #mutate(
    target: URL,
    method: string,
    operation: string,
    object: ResticObjectType | undefined,
    signal?: AbortSignal,
    body?: Uint8Array,
  ): Promise<void> {
    let dispatched = false;
    try {
      const response = await this.#send(
        target,
        method,
        signal,
        new Headers({ "content-type": "application/octet-stream" }),
        body,
        () => {
          dispatched = true;
        },
      );
      await readResponse(response, () => {
        if (response.status !== 200) throw new ResticError(response.status);
      });
    } catch (cause) {
      if (dispatched) throw new ResticPublicationError(operation, object, cause);
      throw cause;
    }
  }
  /** Creates the server's repository directories. It does not create encrypted config, keys or a usable initialized backup repository. */
  async createRepository(options: { readonly signal?: AbortSignal } = {}): Promise<void> {
    const signal = options.signal, target = new URL(this.#endpoint);
    target.search = "?create=true";
    await this.#mutate(target, "POST", "create repository structure", undefined, signal);
  }
  /** Native stat does not verify bytes or protect a later read against a writer or deletion. */
  async stat(value: ResticObjectType, options: { readonly signal?: AbortSignal } = {}): Promise<ResticStatType | null> {
    const object = locator(value),
      signal = options.signal,
      response = await this.#send(this.#url(object), "HEAD", signal);
    return await readResponse(response, () => {
      if (response.status === 404) return null;
      if (response.status !== 200) throw new ResticError(response.status);
      const encoding = response.headers.get("content-encoding");
      if (encoding !== null && encoding.toLowerCase().trim() !== "identity") {
        throw new TypeError("Encoded restic REST metadata cannot establish size.");
      }
      return { size: length(response) };
    });
  }
  /** One complete, bounded V2 native listing, in server order; no cursor, decrypted entries or frozen inventory. */
  async list(
    value: ResticKindType,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly ResticEntryType[]> {
    const parsed = ResticKindSchema.safeParse(value), signal = options.signal;
    if (!parsed.success) throw new TypeError("Invalid restic REST object kind.");
    const response = await this.#send(new URL(`${parsed.data}/`, this.#endpoint), "GET", signal);
    return await readResponse(response, async (text) => {
      if (response.status !== 200) throw new ResticError(response.status);
      if (
        response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !==
          "application/vnd.x.restic.rest.v2"
      ) throw new TypeError("Restic REST listing requires actual V2 response evidence.");
      return listing(await text(), this.#entries);
    });
  }
  /** Server-trusted whole/partial streamed bytes. A digest-shaped object name does not verify an arbitrary range. */
  async download(
    value: ResticObjectType,
    options: { readonly at?: number; readonly length?: number; readonly signal?: AbortSignal } = {},
  ): Promise<ResticDownloadType> {
    const object = locator(value), selected = resolveRange(options);
    if (selected.empty) {
      return {
        bytes: new ReadableStream({
          start(controller) {
            controller.close();
          },
        }),
        size: 0,
        evidence: "server-trusted",
      };
    }
    const headers = new Headers();
    if (selected.header !== undefined) headers.set("range", selected.header);
    const response = await this.#send(this.#url(object), "GET", selected.signal, headers);
    if (response.status !== 200 && response.status !== 206) {
      await readResponse(response, () => {
        throw new ResticError(response.status);
      });
    }
    await assertRangeResponse(response, selected);
    try {
      const size = length(response);
      if (response.body === null) {
        if (size !== 0) throw new TypeError("Restic REST download lacks its body.");
        return {
          bytes: new ReadableStream({
            start(controller) {
              controller.close();
            },
          }),
          size,
          evidence: "server-trusted",
        };
      }
      return {
        bytes: exactLength(response.body, size, {
          label: "Restic REST body",
          resource: "Restic REST",
          signal: selected.signal,
        }),
        size,
        evidence: "server-trusted",
      };
    } catch (reason) {
      await close(response.body === null ? [] : [() => response.body!.cancel(reason)], [reason]);
      throw reason;
    }
  }
  /** Materialized server-trusted bytes; use readVerified for complete named-object SHA256 proof. */
  async read(
    value: ResticObjectType,
    options: { readonly at?: number; readonly length?: number; readonly signal?: AbortSignal } = {},
  ): Promise<Uint8Array<ArrayBuffer>> {
    const object = locator(value), signal = options.signal, at = options.at, size = options.length;
    const response = await this.download(object, {
      ...(signal === undefined ? {} : { signal }),
      ...(at === undefined ? {} : { at }),
      ...(size === undefined ? {} : { length: size }),
    });
    if (response.size > this.#max) {
      const reason = new RangeError("Restic REST materialized read exceeds its byte budget.");
      await close([() => response.bytes.cancel(reason)], [reason]);
    }
    return new Uint8Array(await collectBytes(response.bytes, this.#max, signal, "Restic REST", "object"));
  }
  /** Explicit injected digest capability; hashing checks content identity, not publisher authenticity or restic encryption. */
  async #hash(bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    if (this.#digest === undefined) {
      throw new TypeError("Restic REST hashing requires an explicitly injected SubtleCrypto digest capability.");
    }
    const result = new Uint8Array(await this.#digest("SHA-256", bytes));
    signal?.throwIfAborted();
    if (result.length !== 32) throw new TypeError("Restic REST digest capability returned an invalid SHA256 extent.");
    return Array.from(result, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  /** Complete bounded named-object hash check before returning owned bytes. Config has no storage-ID hash name. */
  async readVerified(
    value: ResticObjectType,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Uint8Array<ArrayBuffer>> {
    const object = locator(value), signal = options.signal;
    if (object.kind === "config") throw new TypeError("Restic config is not addressed by a storage-ID hash.");
    if (this.#digest === undefined) {
      throw new TypeError("Restic REST verification requires an injected digest capability.");
    }
    const bytes = await this.read(object, signal === undefined ? {} : { signal });
    if (await this.#hash(bytes, signal) !== object.id) {
      throw new TypeError("Restic REST object SHA256 differs from its storage ID.");
    }
    return bytes;
  }
  /** Saves copied opaque bytes under their computed SHA256 ID. A 200 acknowledges storage, not a backup commit or remote read-back. */
  async save(
    value: ResticKindType,
    bytes: Uint8Array,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<ResticEntryType> {
    const parsed = ResticKindSchema.safeParse(value), signal = options.signal;
    signal?.throwIfAborted();
    if (!parsed.success) throw new TypeError("Invalid restic REST object kind.");
    if (!isBytes(bytes)) throw new TypeError("Restic REST save requires a Uint8Array.");
    const view = toView(bytes);
    checkInteger(view.length, "Restic REST size", this.#max);
    const owned = new Uint8Array(view), id = await this.#hash(owned, signal);
    const object = locator({ kind: parsed.data, id });
    await this.#mutate(this.#url(object), "POST", "save object", object, signal, owned);
    return Object.freeze({ id, size: owned.length });
  }
  /** Deletes only one explicit named object. Caller owns repository maintenance/locks; removal may make a live backup unrestorable. */
  async remove(value: ResticObjectType, options: { readonly signal?: AbortSignal } = {}): Promise<void> {
    const object = locator(value), signal = options.signal;
    if (object.kind === "config") throw new TypeError("Config deletion is outside this native REST profile.");
    await this.#mutate(this.#url(object), "DELETE", "remove object", object, signal);
  }
}

export type {
  ResticClientOptionsType,
  ResticDownloadType,
  ResticEntryType,
  ResticKindType,
  ResticObjectType,
  ResticStatType,
} from "./types.ts";

export { ResticError, ResticPublicationError } from "./error.ts";
