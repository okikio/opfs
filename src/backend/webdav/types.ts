/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestMetricsType, RequestPolicyType } from "../../client/request.ts";
import type { ObjectGetOptionsType } from "../../driver/object.ts";
import type { ByteSource, ObjectSourceOptionsType } from "../../source.ts";

/** Authentication stays application-owned. Endpoint names one collection, not an arbitrary URL template. */
export interface WebdavClientOptionsType {
  /** Base URL of the service. */
  readonly endpoint: string | URL;
  /** Explicit replay scope binding this collection and its authentication context; omitted identities cannot resume. */
  readonly namespace?: string;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Extra request headers, or a function that gives them for each request URL. */
  readonly headers?: HeadersInit | ((url: URL) => HeadersInit | Promise<HeadersInit>);
  /** Credentials mode for each Fetch request. */
  readonly credentials?: RequestCredentials;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly policy?: RequestPolicyType;
  /** Maximum materialized records in a Depth:1 response. Defaults to 10,000. */
  readonly maxEntries?: number;
}

/** One bounded, validated resource description. Paths are relative to the configured collection. */
export interface WebdavEntryType {
  /** Path of the resource, relative to the root. */
  readonly path: string;
  /** Resource type. */
  readonly kind: "file" | "directory";
  /** Size in bytes, from `getcontentlength`. */
  readonly size?: number;
  /** ETag, from `getetag`. */
  readonly etag?: string;
  /** Modification time in Unix milliseconds, from `getlastmodified`. */
  readonly lastModified?: number;
  /** Content type of the object. */
  readonly mediaType?: string;
}

/** Conditions apply to the addressed resource. There is no automatic mutating retry. */
export interface WebdavWriteOptionsType {
  /** ETag that the resource must have. The write sends `If-Match`. */
  readonly ifMatch?: string;
  /** Write only when the resource does not exist. The write sends `If-None-Match: *`. */
  readonly createOnly?: boolean;
  /** Content type of the object. */
  readonly mediaType?: string;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Native namespace copy/move options. A 207 partial result is a failure, never a success receipt. */
export interface WebdavCopyOptionsType {
  /** Replace an existing destination. Default `false`. */
  readonly overwrite?: boolean;
  /** ETag that the source must have. The copy sends `If-Match`. */
  readonly sourceIfMatch?: string;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Independently useful protocol client; no filesystem or registry is acquired. */
export interface WebdavClient {
  /** Name of the client, for inspection. */
  readonly name: string;
  /** Stable identity of the origin, root and namespace, or `undefined` when the caller gave no namespace. */
  readonly identity: string | undefined;
  /**
   * Reads the properties of one resource, or returns `null` when it does not exist.
   * @param path Resource path under the client's base URL.
   * @param options Cancellation for the request.
   */
  stat(path: string, options?: { readonly signal?: AbortSignal }): Promise<WebdavEntryType | null>;
  /**
   * Lists the members of one collection.
   * @param path Collection path under the client's base URL.
   * @param options Cancellation for the request.
   */
  list(path: string, options?: { readonly signal?: AbortSignal }): Promise<readonly WebdavEntryType[]>;
  /**
   * Downloads one resource as a stream.
   * @param path Resource path under the client's base URL.
   * @param options Range and cancellation.
   */
  get(path: string, options?: ObjectGetOptionsType): Promise<ReadableStream<Uint8Array>>;
  /**
   * Writes one resource and returns its new ETag when the server sends one.
   * @param path Resource path under the client's base URL.
   * @param bytes The resource's bytes.
   * @param options Preconditions, content type and cancellation.
   */
  put(path: string, bytes: Uint8Array, options?: WebdavWriteOptionsType): Promise<{ readonly etag?: string }>;
  /**
   * Creates one collection. The parent must exist.
   * @param path Collection path under the client's base URL.
   * @param options Cancellation for the request.
   */
  mkdir(path: string, options?: { readonly signal?: AbortSignal }): Promise<void>;
  /**
   * Deletes one resource or collection.
   * @param path Path under the client's base URL.
   * @param options Cancellation and an optional `If-Match` ETag.
   */
  remove(path: string, options?: { readonly signal?: AbortSignal; readonly ifMatch?: string }): Promise<void>;
  /**
   * Copies a resource on the server.
   * @param source Path to copy.
   * @param destination Path of the copy.
   * @param options Overwrite policy, a source `If-Match` ETag and cancellation.
   */
  copy(source: string, destination: string, options?: WebdavCopyOptionsType): Promise<void>;
  /**
   * Moves a resource on the server.
   * @param source Path to move.
   * @param destination New path.
   * @param options Overwrite policy, a source `If-Match` ETag and cancellation.
   */
  move(source: string, destination: string, options?: WebdavCopyOptionsType): Promise<void>;
  /**
   * Opens a byte source over one resource that reads it with range requests.
   * @param path Resource path under the client's base URL.
   * @param options Limits and cancellation for reads through the source.
   */
  openSource(path: string, options?: ObjectSourceOptionsType): Promise<ByteSource>;
  /** Returns counts of requests, retries, failures and responses so far. */
  getMetrics(): RequestMetricsType;
}
