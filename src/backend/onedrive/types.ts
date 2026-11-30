/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Names do not identify paths; IDs are scoped to the explicitly selected drive. */
export interface OnedriveItemType {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly kind: "file" | "folder" | "package" | "remote" | "other";
  readonly deleted: boolean;
  /** Informational tags. They do not pin separate download capability requests. */
  readonly etag?: string;
  readonly ctag?: string;
  readonly driveId?: string;
  readonly parentId?: string;
}

/** Graph OAuth and preauthenticated file/session authorities are deliberately separate. */
export interface OnedriveOptionsType {
  readonly driveId: string;
  /** Called only for admitted Graph URLs, never download/upload capabilities. */
  readonly token: (url: URL, signal?: AbortSignal) => string | Promise<string>;
  readonly endpoint?: string | URL;
  readonly fetch?: FetchType;
  readonly request?: RequestPolicyType;
  /** Exact origins only; no wildcard suffix or automatic Graph-origin admission. */
  readonly downloadOrigins?: readonly string[];
  readonly uploadOrigins?: readonly string[];
  /** Optional additional path boundary for admitted upload origins. Each prefix begins and ends with '/'. */
  readonly uploadPrefixes?: readonly string[];
  /** Explicit private fixture policy. HTTPS is required by default for every endpoint/capability. */
  readonly allowHttp?: boolean;
  readonly maxPages?: number;
  readonly maxEntries?: number;
}

/** Creating by parent/name and updating an existing ID are distinct native operations. */
export type OnedriveTargetType =
  | Readonly<{ kind: "create"; parentId: string; name: string; conflict?: "fail" | "replace" | "rename" }>
  | Readonly<{ kind: "update"; itemId: string }>;

/** Sensitive capability and fixed-size source contract retained for explicit recovery. */
export interface OnedriveUploadType {
  readonly url: string;
  readonly driveId: string;
  readonly size: number;
  readonly target: OnedriveTargetType;
  readonly expires: string;
}

/** Inclusive missing extent. An absent end means through the end of the fixed source. */
export interface OnedriveMissingType {
  readonly start: number;
  readonly end?: number;
}

/** Missing ranges can be partial evidence; they are not a committed contiguous offset. */
export type OnedriveUploadStatusType =
  | Readonly<{ complete: false; missing: readonly OnedriveMissingType[]; expires: string }>
  | Readonly<{ complete: true; item: OnedriveItemType }>;

/** One page preserves item identity and opaque continuation authority. */
export interface OnedrivePageType {
  readonly items: readonly OnedriveItemType[];
  readonly next?: string;
}
