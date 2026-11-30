/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** One exact data origin and path subtree explicitly authorized by the application. */
export interface SeafileGrantType {
  readonly origin: string | URL;
  readonly prefix: string;
}

/** Native library metadata. An encrypted library can be inspected but data operations refuse it. */
export interface SeafileLibraryType {
  readonly id: string;
  readonly name: string;
  readonly encrypted: boolean;
  readonly permission: string;
  readonly head?: string;
}

/** Native file/directory identity; IDs are Seafile objects, not verified hashes of complete file bytes. */
export interface SeafileEntryType {
  readonly id: string;
  readonly name: string;
  readonly parent: string;
  readonly kind: "file" | "directory";
  readonly size?: number;
}

/** One native upload acknowledgement. Collisions can rename the created file. */
export interface SeafileReceiptType {
  readonly id: string;
  readonly name: string;
  readonly parent: string;
  readonly size: number;
}

/** Caller-owned streaming response; no stable revision or full hash proof is inferred. */
export interface SeafileDownloadType {
  readonly bytes: ReadableStream<Uint8Array>;
  readonly size: number;
  readonly evidence: "server-trusted";
}

/** Cancellation for one Seafile request. */
export interface SeafileOperationType {
  readonly signal?: AbortSignal;
}

/** Range, limits and cancellation for reading one Seafile file. */
export interface SeafileReadType extends SeafileOperationType {
  readonly at?: number;
  readonly length?: number;
}

/** Explicit user authority. Library-token authentication uses different routes and is outside this profile. */
export interface SeafileClientOptionsType {
  readonly endpoint: string | URL;
  readonly library: string;
  readonly token: string | ((url: URL, signal?: AbortSignal) => string | Promise<string>);
  readonly downloadGrants?: readonly SeafileGrantType[];
  readonly uploadGrants?: readonly SeafileGrantType[];
  readonly fetch?: FetchType;
  readonly policy?: RequestPolicyType;
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB, at most SEAFILE_BUFFER_BYTES. Streaming downloads do not materialize whole objects. */
  readonly maxBytes?: number;
  /** Native directory listing has no cursor; refuse beyond this count, default10000/hard100000. */
  readonly maxEntries?: number;
  /** Credential-free download redirects only, default3/hard8; API and upload redirects always refuse. */
  readonly maxRedirects?: number;
}
