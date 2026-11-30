/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Cancellation is borrowed, and must remain live while a returned stream is consumed. */
export interface CouchdbOperationType {
  readonly signal?: AbortSignal;
}

/** A native document revision selects retained history, which compaction can remove. */
export interface CouchdbReadType extends CouchdbOperationType {
  readonly revision?: string;
}

/** Single HTTP range; length zero returns no existence or revision evidence. */
export interface CouchdbRangeType extends CouchdbReadType {
  readonly at?: number;
  readonly length?: number;
}

/** Creation applies only when the whole document does not exist; revision changes conflict across sibling attachments. */
export type CouchdbPutType =
  & CouchdbOperationType
  & { readonly mediaType?: string }
  & ({ readonly createDocument: true; readonly revision?: never } | {
    readonly revision: string;
    readonly createDocument?: never;
  });

/** Removing an attachment retains the document and may retain historical bytes until native compaction. */
export interface CouchdbRemoveType extends CouchdbOperationType {
  readonly revision: string;
}

/** Native stub metadata. Digest is server-supplied md5-* evidence, not verification or document identity. */
export interface CouchdbAttachmentType {
  readonly name: string;
  readonly mediaType: string;
  readonly length: number;
  readonly digest: string;
  readonly revisionPosition: number;
  readonly encoding?: string;
  readonly encodedLength?: number;
}

/** Only the native identity and attachment stubs are returned; application document fields remain application-owned. */
export interface CouchdbDocumentType {
  readonly id: string;
  readonly revision: string;
  readonly attachments: readonly CouchdbAttachmentType[];
}

/** HEAD reports wire representation size; encoding means this can differ from the logical stub length. */
export interface CouchdbStatType {
  readonly size: number;
  readonly etag: string;
  readonly mediaType: string;
  readonly encoding?: string;
  readonly acceptsRanges: boolean;
}

/** Bytes are server-trusted. Caller must consume or cancel this stream, including when preview stops early. */
export interface CouchdbDownloadType {
  readonly bytes: ReadableStream<Uint8Array>;
  readonly size: number;
  readonly etag?: string;
}

/** Native acknowledgement; accepted means HTTP 202 and does not establish disk storage. Neither state proves cross-cluster replication. */
export interface CouchdbReceiptType {
  readonly id: string;
  readonly revision: string;
  readonly state: "stored" | "accepted";
}

/** Exact database ownership; no endpoint discovery, cookies, ambient credentials, admin operations or general JSON mutation. */
export interface CouchdbClientOptionsType {
  readonly endpoint: string | URL;
  readonly database: string;
  readonly credentials?: (url: URL, signal?: AbortSignal) => HeadersInit | undefined | Promise<HeadersInit | undefined>;
  readonly fetch?: FetchType;
  readonly policy?: RequestPolicyType;
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB; max 64 MiB. Applies to copied uploads and materialized reads, not streamed payload size. */
  readonly maxBytes?: number;
  /** Defaults to 1000, capped at 10000; bounded control JSON is independently limited to 8 MiB. */
  readonly maxAttachments?: number;
}
