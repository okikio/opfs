/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Native paths are case-insensitive service addresses, not an OPFS namespace. */
export interface DropboxMetadataType {
  /** Metadata type, from the `.tag` field. */
  readonly kind: "file" | "folder" | "deleted";
  /** Last path segment, with the case that the user gave. */
  readonly name: string;
  /** Dropbox ID, such as `id:…`. */
  readonly id?: string;
  /** File revision. */
  readonly rev?: string;
  /** Size in bytes. */
  readonly size?: number;
  /** Dropbox's block-composed SHA-256 hash, not a single SHA-256 of the file. */
  readonly contentHash?: string;
  /** Path in lower case. */
  readonly pathLower?: string;
  /** Path with the case that the user gave. */
  readonly pathDisplay?: string;
  /** False when Dropbox cannot download the file directly, as for some cloud documents. */
  readonly downloadable?: boolean;
}

/** A downloadable stored file has an ID, revision and safe byte size. */
export interface DropboxFileType extends DropboxMetadataType {
  /** Always `"file"`. */
  readonly kind: "file";
  /** Dropbox ID. */
  readonly id: string;
  /** File revision. */
  readonly rev: string;
  /** Size in bytes. */
  readonly size: number;
}

/** Account selection is caller-owned; construction does not discover tokens or team roots. */
export interface DropboxOptionsType {
  /** Returns the bearer token for one request URL. The client calls it for each request, so a token can rotate. */
  readonly token: (url: URL, signal?: AbortSignal) => string | Promise<string>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Base URL of the service. */
  readonly endpoint?: string | URL;
  /** Base URL of the Dropbox content API. Default: `https://content.dropboxapi.com/2/`. */
  readonly contentEndpoint?: string | URL;
  /** HTTP is only for explicit private fixtures. Production endpoints require HTTPS. */
  readonly allowHttp?: boolean;
  /** Namespace ID for the `Dropbox-API-Path-Root` header, to address a team space. */
  readonly namespaceId?: string;
  /** Team member ID for the `Dropbox-API-Select-User` header. */
  readonly selectUser?: string;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly request?: RequestPolicyType;
  /** Largest number of pages that one list reads. */
  readonly maxPages?: number;
  /** Largest number of entries that one list returns. */
  readonly maxEntries?: number;
  /** Materialized upload/read admission; default 8 MiB, maximum 150 MiB. */
  readonly maxBytes?: number;
}

/** Native continuation evidence is not an atomic directory snapshot. */
export interface DropboxPageType {
  /** Entries of this page. */
  readonly entries: readonly DropboxMetadataType[];
  /** Cursor to continue the list. */
  readonly cursor: string;
  /** True when more entries follow. */
  readonly hasMore: boolean;
}

/** A download transfers its exact-extent stream to the caller, who must consume or cancel it. */
export interface DropboxDownloadType {
  /** Metadata of the file that was downloaded. */
  readonly file: DropboxFileType;
  /** The content bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
}

/** Paths and IDs remain distinct from immutable revision read references. */
export interface DropboxReadOptionsType {
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Strict conflicts and disabled autorename prevent an update from silently choosing another target. */
export interface DropboxCommitType {
  /** Path of the file to commit. */
  readonly path: string;
  /** Write mode: `add` creates a new file, `overwrite` replaces any file, `update` replaces only the given revision. */
  readonly mode: "add" | "overwrite" | Readonly<{ update: string }>;
}

/** Sensitive session ID and acknowledged offset. No status endpoint or final receipt is implied. */
export interface DropboxSessionType {
  /** Upload session ID. */
  readonly sessionId: string;
  /** Bytes that the session received. */
  readonly offset: number;
}

/** Full-file receipt admission is separate from hashing the bytes in the final session call. */
export interface DropboxFinishOptionsType {
  /** Total size of the file in bytes. */
  readonly size: number;
  /** Dropbox content hash of the whole file. Dropbox checks it when it commits the file. */
  readonly contentHash?: string;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}
