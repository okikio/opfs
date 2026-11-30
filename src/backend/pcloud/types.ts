/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Native identities stay decimal strings even when JSON encodes them as uint64 numbers. */
export interface PcloudMetadataType {
  readonly kind: "file" | "folder";
  readonly id: string;
  readonly name: string;
  readonly parentId?: string;
  readonly size?: number;
  /** Opaque provider numeric content hash; not an authenticated cryptographic digest. */
  readonly hash?: string;
  readonly deleted: boolean;
}

/** A stored file has a safely indexable size. IDs remain scoped to the caller's account. */
export interface PcloudFileType extends PcloudMetadataType {
  readonly kind: "file";
  readonly size: number;
}

/** Choose the API region explicitly. Connection authentication is reset on every request. */
export interface PcloudOptionsType {
  readonly endpoint: string | URL;
  readonly token: (url: URL, signal?: AbortSignal) => string | Promise<string>;
  readonly fetch?: FetchType;
  readonly request?: RequestPolicyType;
  /** Exact origins admitted for signed content hops, including redirects. Default none. */
  readonly downloadOrigins?: readonly string[];
  /** Private protocol fixtures only; HTTPS is the production default. */
  readonly allowHttp?: boolean;
  /** Default 8 MiB; implementation ceiling 64 MiB. */
  readonly maxBytes?: number;
  /** Direct-child listing cap, default 10,000 and ceiling 100,000. No pagination is invented. */
  readonly maxEntries?: number;
}

/** Revision selection is native request context, not proof of immutable random access. */
export interface PcloudReadOptionsType {
  readonly revisionId?: string;
  readonly at?: number;
  readonly length?: number;
  readonly signal?: AbortSignal;
}

/** Signed URLs are secrets. The caller must not log or persist them as stable identities. */
export interface PcloudLinkType {
  readonly url: string;
  /** UTC Unix timestamp seconds, retained as an exact decimal string. */
  readonly expires: string;
}

/** Server-trusted bytes transfer ownership of the stream; consume or cancel it. */
export interface PcloudDownloadType {
  readonly bytes: ReadableStream<Uint8Array>;
  readonly length: number;
  readonly file: PcloudFileType;
  readonly evidence: "server-trusted";
}
