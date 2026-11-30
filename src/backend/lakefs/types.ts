/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Server metadata, not proof of an object's digest or underlying storage immutability. */
export interface LakefsStatType {
  /** Object path in the ref. */
  readonly path: string;
  /** `object` for an object, `common_prefix` for a prefix in a delimiter list. */
  readonly kind: "object" | "common_prefix";
  /** Size in bytes, for an object. */
  readonly size?: number;
  /** Checksum of the object, as lakeFS reports it. */
  readonly checksum?: string;
  /** Unix epoch milliseconds, converted from native integer seconds. */
  readonly modified?: number;
  /** Content type, for an object. */
  readonly mediaType?: string;
}

/** Native ref name and its reported committed head; a branch may also contain staged changes. */
export interface LakefsRefType {
  /** Ref ID: a branch, tag or commit. */
  readonly id: string;
  /** Commit ID that the ref points to. */
  readonly commit: string;
}

/** Native committed repository state. Commit IDs are opaque, not payload hashes verified by this client. */
export interface LakefsCommitType {
  /** Commit ID. */
  readonly id: string;
  /** Parent commit IDs. */
  readonly parents: readonly string[];
  /** Commit message. */
  readonly message: string;
  /** Committer name. */
  readonly committer: string;
  /** Unix epoch milliseconds, converted from native integer seconds. */
  readonly created: number;
}

/** One bounded native page; the caller owns traversal and mutable-branch consistency. */
export interface LakefsPageType {
  /** Objects of this page. */
  readonly objects: readonly LakefsStatType[];
  /** Cursor of the next page. Absent when this page is the last one. */
  readonly cursor?: string;
}

/** The caller consumes or cancels exact response bytes; no complete checksum proof is implied. */
export interface LakefsDownloadType {
  /** The content bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** Size of the object in bytes. */
  readonly size: number;
  /** The server reported these values. The client does not check them. */
  readonly evidence: "server-trusted";
}

/** Shared cancellation; no resource ownership is transferred by a signal. */
export interface LakefsOperationType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Native reads accept one byte interval, with normal EOF clamping. */
export interface LakefsReadType extends LakefsOperationType {
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the object. */
  readonly length?: number;
}

/** Native conditions are provider values; they do not turn staging into a repository commit. */
export interface LakefsPutType extends LakefsOperationType {
  /** The pinned native server does not implement ETag replacement conditions. */
  readonly ifMatch?: never;
  /** `*` writes only when the path has no object. */
  readonly ifNoneMatch?: "*";
  /** Content type of the object. */
  readonly mediaType?: string;
}

/** Caller-supplied authority scoped to one repository and API base. */
export interface LakefsClientOptionsType {
  /** Service base URL, optionally below a reverse-proxy prefix; /api/v1/ is appended. */
  readonly endpoint: string | URL;
  /** Repository name. */
  readonly repository: string;
  /** Complete Authorization value; no token/account discovery is performed. */
  readonly credentials?: (url: URL, signal?: AbortSignal) => string | undefined | Promise<string | undefined>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly policy?: RequestPolicyType;
  /** Allow a plain `http:` endpoint. Default `false`, because credentials and data then travel without encryption. */
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB and cannot exceed LAKEFS_BUFFER_BYTES. */
  readonly maxBytes?: number;
}
