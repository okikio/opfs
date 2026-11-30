/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Server metadata, not proof of an object's digest or underlying storage immutability. */
export interface LakefsStatType {
  readonly path: string;
  readonly kind: "object" | "common_prefix";
  readonly size?: number;
  readonly checksum?: string;
  /** Unix epoch milliseconds, converted from native integer seconds. */
  readonly modified?: number;
  readonly mediaType?: string;
}

/** Native ref name and its reported committed head; a branch may also contain staged changes. */
export interface LakefsRefType {
  readonly id: string;
  readonly commit: string;
}

/** Native committed repository state. Commit IDs are opaque, not payload hashes verified by this client. */
export interface LakefsCommitType {
  readonly id: string;
  readonly parents: readonly string[];
  readonly message: string;
  readonly committer: string;
  /** Unix epoch milliseconds, converted from native integer seconds. */
  readonly created: number;
}

/** One bounded native page; the caller owns traversal and mutable-branch consistency. */
export interface LakefsPageType {
  readonly objects: readonly LakefsStatType[];
  readonly cursor?: string;
}

/** The caller consumes or cancels exact response bytes; no complete checksum proof is implied. */
export interface LakefsDownloadType {
  readonly bytes: ReadableStream<Uint8Array>;
  readonly size: number;
  readonly evidence: "server-trusted";
}

/** Shared cancellation; no resource ownership is transferred by a signal. */
export interface LakefsOperationType {
  readonly signal?: AbortSignal;
}

/** Native reads accept one byte interval, with normal EOF clamping. */
export interface LakefsReadType extends LakefsOperationType {
  readonly at?: number;
  readonly length?: number;
}

/** Native conditions are provider values; they do not turn staging into a repository commit. */
export interface LakefsPutType extends LakefsOperationType {
  /** The pinned native server does not implement ETag replacement conditions. */
  readonly ifMatch?: never;
  readonly ifNoneMatch?: "*";
  readonly mediaType?: string;
}

/** Caller-supplied authority scoped to one repository and API base. */
export interface LakefsClientOptionsType {
  /** Service base URL, optionally below a reverse-proxy prefix; /api/v1/ is appended. */
  readonly endpoint: string | URL;
  readonly repository: string;
  /** Complete Authorization value; no token/account discovery is performed. */
  readonly credentials?: (url: URL, signal?: AbortSignal) => string | undefined | Promise<string | undefined>;
  readonly fetch?: FetchType;
  readonly policy?: RequestPolicyType;
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB and cannot exceed LAKEFS_BUFFER_BYTES. */
  readonly maxBytes?: number;
}
