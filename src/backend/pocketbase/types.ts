/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** The caller selects a collection and file field; no schema or login is discovered. */
export interface PocketbaseOptionsType {
  /** Base URL of the service. */
  readonly endpoint: string | URL;
  /** Name or ID of the collection. */
  readonly collection: string;
  /** Name of the file field. */
  readonly field: string;
  /** Return the complete native Authorization header value. Never invoked for file downloads. */
  readonly credentials?: (url: URL, signal?: AbortSignal) => string | undefined | PromiseLike<string | undefined>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly request?: RequestPolicyType;
  /** Allow a plain `http:` endpoint. Default `false`, because credentials and data then travel without encryption. */
  readonly allowHttp?: boolean;
  /** Largest file to read or write, in bytes. */
  readonly maxBytes?: number;
}

/** File names are server-returned names, not the original local upload names. Data remains inert native record data. */
export interface PocketbaseRecordType {
  /** Record ID. */
  readonly id: string;
  /** Collection ID. */
  readonly collectionId: string;
  /** Collection name. */
  readonly collectionName: string;
  /** File names in the file field. */
  readonly files: readonly string[];
  /** Other fields of the record. */
  readonly data: Readonly<Record<string, unknown>>;
}

/** Native page evidence; pages are not a snapshot and totals can change. */
export interface PocketbasePageType {
  /** Page number, from 1. */
  readonly page: number;
  /** Records on one page. */
  readonly perPage: number;
  /** Number of records in the whole list. */
  readonly totalItems: number;
  /** Number of pages in the whole list. */
  readonly totalPages: number;
  /** Records of this page. */
  readonly items: readonly PocketbaseRecordType[];
}

/** Byte parts are copied before asynchronous credential acquisition. Original names can be sanitized by the server. */
export interface PocketbaseFileType {
  /** File name. */
  readonly name: string;
  /** File bytes. */
  readonly bytes: Uint8Array;
  /** Content type of the object. */
  readonly mediaType?: string;
}

/** Small scalar record fields only; collection administration and relation expansion are separate APIs. */
export type PocketbaseDataType = Readonly<Record<string, string | number | boolean | null>>;

/** A file token is separate from an API Authorization token. No automatic token acquisition occurs. */
export interface PocketbaseReadOptionsType {
  /** File token for a protected file, from `/api/files/token`. */
  readonly token?: string;
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** A caller-owned stream; consume to EOF or await cancellation. Size is only response extent evidence. */
export interface PocketbaseDownloadType {
  /** The content bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** Size in bytes, when the response gave it. */
  readonly size?: number;
  /** The server reported these values. The client does not check them. */
  readonly evidence: "server-trusted";
}
