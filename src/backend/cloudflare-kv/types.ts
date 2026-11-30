/** The data and contract types of `driver.ts`, which re-exports the public ones. @module */
import type { ObjectDriver, ObjectListOptionsType, ObjectStatType } from "../../driver/object.ts";

/** Narrow native binding surface. The caller owns credentials, runtime and namespace lifetime. */
export interface CloudflareKvBinding {
  /** Reads a value and its metadata, as the Workers KV binding does. */
  getWithMetadata(
    key: string,
    options: { type: "stream"; cacheTtl?: number },
  ): Promise<{ value: ReadableStream<Uint8Array> | null; metadata: unknown }>;
  /** Writes a value with optional metadata and expiry, as the Workers KV binding does. */
  put(key: string, value: ArrayBuffer, options?: { metadata?: object; expirationTtl?: number }): Promise<void>;
  /** Deletes a key, as the Workers KV binding does. */
  delete(key: string): Promise<void>;
  /** Lists keys by prefix, one page at a time, as the Workers KV binding does. */
  list(
    options?: { prefix?: string; limit?: number; cursor?: string },
  ): Promise<
    { keys: { name: string; expiration?: number; metadata?: unknown }[]; list_complete: boolean; cursor?: string }
  >;
}

/** Reserve this prefix exclusively for the versioned raw-value layout; values outside it are never inspected. */
export interface CloudflareKvOptionsType {
  readonly prefix: string;
  readonly maxReadBytes?: number;
  readonly maxUploadBytes?: number;
  readonly maxChunkBytes?: number;
  readonly cacheTtl?: number;
  /** Applies to all writes, including directory markers. Defaults to no expiration. Minimum 60 seconds. */
  readonly expirationTtl?: number;
  readonly identity?: string;
}

/** Direct native listing retains expiration facts which portable ObjectStatType cannot represent. */
export interface CloudflareKvPageType {
  readonly keys: readonly (ObjectStatType & { readonly key: string; readonly expiration?: number })[];
  readonly cursor?: string;
}

/** Native one-page listing stays independently usable, with eventual consistency explicitly retained. */
export interface CloudflareKvDriver extends ObjectDriver {
  readonly consistency: "eventual";
  /**
   * Lists one page of stored keys under a prefix.
   * @param options Prefix, page size and cursor. Delimiters are not supported.
   */
  listKeys(options: Omit<ObjectListOptionsType, "delimiter">): Promise<CloudflareKvPageType>;
}
