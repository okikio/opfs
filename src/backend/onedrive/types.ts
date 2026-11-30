/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Names do not identify paths; IDs are scoped to the explicitly selected drive. */
export interface OnedriveItemType {
  /** Item ID. */
  readonly id: string;
  /** Item name. */
  readonly name: string;
  /** Size in bytes. */
  readonly size: number;
  /** Item type, from the facets of the item. */
  readonly kind: "file" | "folder" | "package" | "remote" | "other";
  /** True when the item has the `deleted` facet. */
  readonly deleted: boolean;
  /** Informational tags. They do not pin separate download capability requests. */
  readonly etag?: string;
  /** cTag of the item. It changes when the content changes. */
  readonly ctag?: string;
  /** ID of the drive of the item. */
  readonly driveId?: string;
  /** ID of the parent item. */
  readonly parentId?: string;
}

/** Graph OAuth and preauthenticated file/session authorities are deliberately separate. */
export interface OnedriveOptionsType {
  /** ID of the drive to use. */
  readonly driveId: string;
  /** Called only for admitted Graph URLs, never download/upload capabilities. */
  readonly token: (url: URL, signal?: AbortSignal) => string | Promise<string>;
  /** Base URL of the service. */
  readonly endpoint?: string | URL;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly request?: RequestPolicyType;
  /** Exact origins only; no wildcard suffix or automatic Graph-origin admission. */
  readonly downloadOrigins?: readonly string[];
  /** Exact origins that upload session URLs can have. */
  readonly uploadOrigins?: readonly string[];
  /** Optional additional path boundary for admitted upload origins. Each prefix begins and ends with '/'. */
  readonly uploadPrefixes?: readonly string[];
  /** Explicit private fixture policy. HTTPS is required by default for every endpoint/capability. */
  readonly allowHttp?: boolean;
  /** Largest number of pages that one list reads. */
  readonly maxPages?: number;
  /** Largest number of entries that one list returns. */
  readonly maxEntries?: number;
}

/** Creating by parent/name and updating an existing ID are distinct native operations. */
export type OnedriveTargetType =
  | Readonly<{ kind: "create"; parentId: string; name: string; conflict?: "fail" | "replace" | "rename" }>
  | Readonly<{ kind: "update"; itemId: string }>;

/** Sensitive capability and fixed-size source contract retained for explicit recovery. */
export interface OnedriveUploadType {
  /** URL of the upload session. */
  readonly url: string;
  /** ID of the drive. */
  readonly driveId: string;
  /** Total size of the upload in bytes. */
  readonly size: number;
  /** The item that the upload creates or replaces. */
  readonly target: OnedriveTargetType;
  /** Time when the session expires, as the service reported it. */
  readonly expires: string;
}

/** Inclusive missing extent. An absent end means through the end of the fixed source. */
export interface OnedriveMissingType {
  /** First missing byte. */
  readonly start: number;
  /** Last missing byte, inclusive. Absent means to the end of the file. */
  readonly end?: number;
}

/** Missing ranges can be partial evidence; they are not a committed contiguous offset. */
export type OnedriveUploadStatusType =
  | Readonly<{ complete: false; missing: readonly OnedriveMissingType[]; expires: string }>
  | Readonly<{ complete: true; item: OnedriveItemType }>;

/** One page preserves item identity and opaque continuation authority. */
export interface OnedrivePageType {
  /** Items of this page. */
  readonly items: readonly OnedriveItemType[];
  /** URL of the next page. Absent when this page is the last one. */
  readonly next?: string;
}
