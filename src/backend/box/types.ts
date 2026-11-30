/**
 * Item, file, upload and part types for the Box client.
 *
 * @module
 */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Native items retain IDs and kinds instead of being projected into portable paths. */
export interface BoxItemType {
  /** Box item ID. */
  readonly id: string;
  /** Item type. */
  readonly kind: "file" | "folder" | "web_link";
  /** Item name. */
  readonly name: string;
  /** Size in bytes, when Box reports it. */
  readonly size?: number;
  /** Legacy provider checksum; not collision-resistant content authentication. */
  readonly sha1?: string;
  /** Native opaque metadata condition. Do not strengthen it into an HTTP representation validator. */
  readonly etag?: string;
  /** ID of the current file version, for a file. */
  readonly versionId?: string;
  /** ID of the parent folder, when Box reports it. */
  readonly parentId?: string;
}

/** Stored-file metadata is different from a folder or web link. */
export interface BoxFileType extends BoxItemType {
  /** Always `"file"`. */
  readonly kind: "file";
  /** Size in bytes. */
  readonly size: number;
  /** ID of the current file version. */
  readonly versionId: string;
}

/** A specific retained version belongs to the requested file route. Retention remains provider-owned. */
export interface BoxVersionType {
  /** File version ID. */
  readonly id: string;
  /** Size of the version in bytes. */
  readonly size: number;
  /** SHA-1 of the version, as hexadecimal text, when Box reports it. */
  readonly sha1?: string;
}

/** OAuth, account selection and refresh belong to the caller, never a capability redirect. */
export interface BoxOptionsType {
  /** Returns the bearer token for one request URL. The client calls it for each request, so a token can rotate. */
  readonly token: (url: URL, signal?: AbortSignal) => string | Promise<string>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Base URL of the service. */
  readonly endpoint?: string | URL;
  /** Base URL of the Box upload API. Default: `https://upload.box.com/api/2.0/`. */
  readonly uploadEndpoint?: string | URL;
  /** User ID to act as, sent in the `As-User` header. */
  readonly asUser?: string;
  /** Exact origins to which server-supplied session endpoints may grant OAuth. Default: configured upload origin only. */
  readonly uploadOrigins?: readonly string[];
  /** Exact origins for signed file capabilities. Default empty; no implicit Box suffix trust. */
  readonly downloadOrigins?: readonly string[];
  /** Allow a plain `http:` endpoint. Default `false`, because credentials and data then travel without encryption. */
  readonly allowHttp?: boolean;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly request?: RequestPolicyType;
  /** Largest download or upload body, in bytes. */
  readonly maxBytes?: number;
  /** Largest number of pages that one list reads. */
  readonly maxPages?: number;
  /** Largest number of entries that one list returns. */
  readonly maxEntries?: number;
  /** Largest number of parts that one chunked upload can have. */
  readonly maxParts?: number;
}

/** Creation names are literal provider names. Replacement uses a stable native ID. */
export type BoxTargetType =
  | Readonly<{ kind: "create"; folderId: string; name: string }>
  | Readonly<{ kind: "replace"; fileId: string; ifMatch?: string }>;

/** Native marker pages do not establish a directory snapshot. */
export interface BoxPageType {
  /** Items of this page. */
  readonly entries: readonly BoxItemType[];
  /** Marker of the next page. Absent when this page is the last one. */
  readonly nextMarker?: string;
}

/** Download is pinned to a selected native version and transfers stream ownership. */
export interface BoxDownloadType {
  /** File ID. */
  readonly fileId: string;
  /** The version that was downloaded. */
  readonly version: BoxVersionType;
  /** File bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
}

/** Byte ranges retain ordinary EOF clamping; no range digest proof is implied. */
export interface BoxReadOptionsType {
  /** File version to read. Absent reads the current version. */
  readonly versionId?: string;
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Caller-retained session context contains its fixed source size and exact admitted endpoints. */
export interface BoxUploadType {
  /** Upload session ID. */
  readonly id: string;
  /** Total size of the file in bytes. */
  readonly size: number;
  /** Size of each part in bytes, as Box chose it. */
  readonly partSize: number;
  /** Number of parts. */
  readonly totalParts: number;
  /** Time when the session expires, as Box reported it. */
  readonly expires: string;
  /** The file or folder that the upload creates or replaces. */
  readonly target: BoxTargetType;
  /** URL of the upload session. */
  readonly endpoint: string;
}

/** A part receipt acknowledges one extent, not a contiguous prefix or published file. */
export interface BoxPartType {
  /** Part ID from Box. */
  readonly id: string;
  /** Byte offset of the part in the file. */
  readonly offset: number;
  /** Size of the part in bytes. */
  readonly size: number;
  /** SHA-1 of the part, Base64 encoded. */
  readonly sha1: string;
}

/** Processing counts do not identify which extents are present. */
export interface BoxUploadStatusType {
  /** The upload session. */
  readonly upload: BoxUploadType;
  /** Number of parts that Box processed. */
  readonly processedParts: number;
}

/** Offset pagination can contain sparse positions; offset/total are provider item positions. */
export interface BoxPartsPageType {
  /** Parts of this page. */
  readonly parts: readonly BoxPartType[];
  /** Offset of this page in the part list. */
  readonly offset: number;
  /** Largest number of parts on one page. */
  readonly limit: number;
  /** Number of parts in the session. */
  readonly total: number;
}

/** HTTP 202 is an explicit pending commit, never a fabricated file receipt. */
export type BoxCommitType =
  | Readonly<{ complete: false; retryAfterSeconds: number }>
  | Readonly<{ complete: true; file: BoxFileType }>;
