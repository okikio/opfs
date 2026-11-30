/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Native identities stay decimal strings even when JSON encodes them as uint64 numbers. */
export interface PcloudMetadataType {
  /** Metadata type. */
  readonly kind: "file" | "folder";
  /** File or folder ID. */
  readonly id: string;
  /** Name. */
  readonly name: string;
  /** ID of the parent folder. */
  readonly parentId?: string;
  /** Size in bytes, for a file. */
  readonly size?: number;
  /** Opaque provider numeric content hash; not an authenticated cryptographic digest. */
  readonly hash?: string;
  /** True when the item is deleted. */
  readonly deleted: boolean;
}

/** A stored file has a safely indexable size. IDs remain scoped to the caller's account. */
export interface PcloudFileType extends PcloudMetadataType {
  /** Always `"file"`. */
  readonly kind: "file";
  /** Size in bytes. */
  readonly size: number;
}

/** Choose the API region explicitly. Connection authentication is reset on every request. */
export interface PcloudOptionsType {
  /** Base URL of the service. */
  readonly endpoint: string | URL;
  /** Returns the bearer token for one request URL. The client calls it for each request, so a token can rotate. */
  readonly token: (url: URL, signal?: AbortSignal) => string | Promise<string>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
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
  /** Revision ID to read. Absent reads the current revision. */
  readonly revisionId?: string;
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Signed URLs are secrets. The caller must not log or persist them as stable identities. */
export interface PcloudLinkType {
  /** Download URL from `getfilelink`. */
  readonly url: string;
  /** UTC Unix timestamp seconds, retained as an exact decimal string. */
  readonly expires: string;
}

/** Server-trusted bytes transfer ownership of the stream; consume or cancel it. */
export interface PcloudDownloadType {
  /** The content bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** Number of bytes in the stream. */
  readonly length: number;
  /** Metadata of the file. */
  readonly file: PcloudFileType;
  /** The server reported these values. The client does not check them. */
  readonly evidence: "server-trusted";
}
