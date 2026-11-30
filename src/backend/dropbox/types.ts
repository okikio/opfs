/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Native paths are case-insensitive service addresses, not an OPFS namespace. */
export interface DropboxMetadataType {
  readonly kind: "file" | "folder" | "deleted";
  readonly name: string;
  readonly id?: string;
  readonly rev?: string;
  readonly size?: number;
  /** Dropbox's block-composed SHA-256 hash, not a single SHA-256 of the file. */
  readonly contentHash?: string;
  readonly pathLower?: string;
  readonly pathDisplay?: string;
  readonly downloadable?: boolean;
}

/** A downloadable stored file has an ID, revision and safe byte size. */
export interface DropboxFileType extends DropboxMetadataType {
  readonly kind: "file";
  readonly id: string;
  readonly rev: string;
  readonly size: number;
}

/** Account selection is caller-owned; construction does not discover tokens or team roots. */
export interface DropboxOptionsType {
  readonly token: (url: URL, signal?: AbortSignal) => string | Promise<string>;
  readonly fetch?: FetchType;
  readonly endpoint?: string | URL;
  readonly contentEndpoint?: string | URL;
  /** HTTP is only for explicit private fixtures. Production endpoints require HTTPS. */
  readonly allowHttp?: boolean;
  readonly namespaceId?: string;
  readonly selectUser?: string;
  readonly request?: RequestPolicyType;
  readonly maxPages?: number;
  readonly maxEntries?: number;
  /** Materialized upload/read admission; default 8 MiB, maximum 150 MiB. */
  readonly maxBytes?: number;
}

/** Native continuation evidence is not an atomic directory snapshot. */
export interface DropboxPageType {
  readonly entries: readonly DropboxMetadataType[];
  readonly cursor: string;
  readonly hasMore: boolean;
}

/** A download transfers its exact-extent stream to the caller, who must consume or cancel it. */
export interface DropboxDownloadType {
  readonly file: DropboxFileType;
  readonly bytes: ReadableStream<Uint8Array>;
}

/** Paths and IDs remain distinct from immutable revision read references. */
export interface DropboxReadOptionsType {
  readonly at?: number;
  readonly length?: number;
  readonly signal?: AbortSignal;
}

/** Strict conflicts and disabled autorename prevent an update from silently choosing another target. */
export interface DropboxCommitType {
  readonly path: string;
  readonly mode: "add" | "overwrite" | Readonly<{ update: string }>;
}

/** Sensitive session ID and acknowledged offset. No status endpoint or final receipt is implied. */
export interface DropboxSessionType {
  readonly sessionId: string;
  readonly offset: number;
}

/** Full-file receipt admission is separate from hashing the bytes in the final session call. */
export interface DropboxFinishOptionsType {
  readonly size: number;
  readonly contentHash?: string;
  readonly signal?: AbortSignal;
}
