/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** The caller selects a collection and file field; no schema or login is discovered. */
export interface PocketbaseOptionsType {
  readonly endpoint: string | URL;
  readonly collection: string;
  readonly field: string;
  /** Return the complete native Authorization header value. Never invoked for file downloads. */
  readonly credentials?: (url: URL, signal?: AbortSignal) => string | undefined | PromiseLike<string | undefined>;
  readonly fetch?: FetchType;
  readonly request?: RequestPolicyType;
  readonly allowHttp?: boolean;
  readonly maxBytes?: number;
}

/** File names are server-returned names, not the original local upload names. Data remains inert native record data. */
export interface PocketbaseRecordType {
  readonly id: string;
  readonly collectionId: string;
  readonly collectionName: string;
  readonly files: readonly string[];
  readonly data: Readonly<Record<string, unknown>>;
}

/** Native page evidence; pages are not a snapshot and totals can change. */
export interface PocketbasePageType {
  readonly page: number;
  readonly perPage: number;
  readonly totalItems: number;
  readonly totalPages: number;
  readonly items: readonly PocketbaseRecordType[];
}

/** Byte parts are copied before asynchronous credential acquisition. Original names can be sanitized by the server. */
export interface PocketbaseFileType {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly mediaType?: string;
}

/** Small scalar record fields only; collection administration and relation expansion are separate APIs. */
export type PocketbaseDataType = Readonly<Record<string, string | number | boolean | null>>;

/** A file token is separate from an API Authorization token. No automatic token acquisition occurs. */
export interface PocketbaseReadOptionsType {
  readonly token?: string;
  readonly at?: number;
  readonly length?: number;
  readonly signal?: AbortSignal;
}

/** A caller-owned stream; consume to EOF or await cancellation. Size is only response extent evidence. */
export interface PocketbaseDownloadType {
  readonly bytes: ReadableStream<Uint8Array>;
  readonly size?: number;
  readonly evidence: "server-trusted";
}
