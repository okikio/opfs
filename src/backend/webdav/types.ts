/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestMetricsType, RequestPolicyType } from "../../client/request.ts";
import type { ObjectGetOptionsType } from "../../driver/object.ts";
import type { ByteSource, ObjectSourceOptionsType } from "../../source.ts";

/** Authentication stays application-owned. Endpoint names one collection, not an arbitrary URL template. */
export interface WebdavClientOptionsType {
  readonly endpoint: string | URL;
  /** Explicit replay scope binding this collection and its authentication context; omitted identities cannot resume. */
  readonly namespace?: string;
  readonly fetch?: FetchType;
  readonly headers?: HeadersInit | ((url: URL) => HeadersInit | Promise<HeadersInit>);
  readonly credentials?: RequestCredentials;
  readonly policy?: RequestPolicyType;
  /** Maximum materialized records in a Depth:1 response. Defaults to 10,000. */
  readonly maxEntries?: number;
}

/** One bounded, validated resource description. Paths are relative to the configured collection. */
export interface WebdavEntryType {
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly size?: number;
  readonly etag?: string;
  readonly lastModified?: number;
  readonly mediaType?: string;
}

/** Conditions apply to the addressed resource. There is no automatic mutating retry. */
export interface WebdavWriteOptionsType {
  readonly ifMatch?: string;
  readonly createOnly?: boolean;
  readonly mediaType?: string;
  readonly signal?: AbortSignal;
}

/** Native namespace copy/move options. A 207 partial result is a failure, never a success receipt. */
export interface WebdavCopyOptionsType {
  readonly overwrite?: boolean;
  readonly sourceIfMatch?: string;
  readonly signal?: AbortSignal;
}

/** Independently useful protocol client; no filesystem or registry is acquired. */
export interface WebdavClient {
  readonly name: string;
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
