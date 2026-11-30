/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Cancellation is borrowed, and must remain live while a returned stream is consumed. */
export interface CouchdbOperationType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** A native document revision selects retained history, which compaction can remove. */
export interface CouchdbReadType extends CouchdbOperationType {
  /** Document revision to read. Absent reads the current revision. */
  readonly revision?: string;
}

/** Single HTTP range; length zero returns no existence or revision evidence. */
export interface CouchdbRangeType extends CouchdbReadType {
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the attachment. */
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
  /** Current document revision. The remove fails when the document changed. */
  readonly revision: string;
}

/** Native stub metadata. Digest is server-supplied md5-* evidence, not verification or document identity. */
export interface CouchdbAttachmentType {
  /** Attachment name. */
  readonly name: string;
  /** Content type of the attachment. */
  readonly mediaType: string;
  /** Size of the attachment in bytes. */
  readonly length: number;
  /** Digest of the attachment, as CouchDB reports it, such as `md5-…`. */
  readonly digest: string;
  /** Revision position when the attachment was last changed. */
  readonly revisionPosition: number;
  /** Content encoding that CouchDB stores, such as `gzip`, when there is one. */
  readonly encoding?: string;
  /** Size of the encoded attachment in bytes, when it is encoded. */
  readonly encodedLength?: number;
}

/** Only the native identity and attachment stubs are returned; application document fields remain application-owned. */
export interface CouchdbDocumentType {
  /** Document ID. */
  readonly id: string;
  /** Current document revision. */
  readonly revision: string;
  /** Attachments of the document. */
  readonly attachments: readonly CouchdbAttachmentType[];
}

/** HEAD reports wire representation size; encoding means this can differ from the logical stub length. */
export interface CouchdbStatType {
  /** Size of the attachment in bytes. */
  readonly size: number;
  /** ETag of the attachment. */
  readonly etag: string;
  /** Content type of the attachment. */
  readonly mediaType: string;
  /** Content encoding of the response, when there is one. */
  readonly encoding?: string;
  /** True when CouchDB accepts range requests for the attachment. */
  readonly acceptsRanges: boolean;
}

/** Bytes are server-trusted. Caller must consume or cancel this stream, including when preview stops early. */
export interface CouchdbDownloadType {
  /** Attachment bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** Size of the attachment in bytes. */
  readonly size: number;
  /** ETag of the attachment, when the response gave one. */
  readonly etag?: string;
}

/** Native acknowledgement; accepted means HTTP 202 and does not establish disk storage. Neither state proves cross-cluster replication. */
export interface CouchdbReceiptType {
  /** Document ID. */
  readonly id: string;
  /** New document revision. */
  readonly revision: string;
  /** `stored` when CouchDB wrote the change (201), `accepted` when it accepted the change but did not write it to disk yet (202). */
  readonly state: "stored" | "accepted";
}

/** Exact database ownership; no endpoint discovery, cookies, ambient credentials, admin operations or general JSON mutation. */
export interface CouchdbClientOptionsType {
  /** Base URL of the service. */
  readonly endpoint: string | URL;
  /** Name of the database. */
  readonly database: string;
  /** Returns the credential for one request URL. The client calls it for each request, so a credential can rotate. */
  readonly credentials?: (url: URL, signal?: AbortSignal) => HeadersInit | undefined | Promise<HeadersInit | undefined>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly policy?: RequestPolicyType;
  /** Allow a plain `http:` endpoint. Default `false`, because credentials and data then travel without encryption. */
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB; max 64 MiB. Applies to copied uploads and materialized reads, not streamed payload size. */
  readonly maxBytes?: number;
  /** Defaults to 1000, capped at 10000; bounded control JSON is independently limited to 8 MiB. */
  readonly maxAttachments?: number;
}
