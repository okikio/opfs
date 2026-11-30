/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** One exact data origin and path subtree explicitly authorized by the application. */
export interface SeafileGrantType {
  /** Origin that the grant applies to. */
  readonly origin: string | URL;
  /** Path prefix that the grant applies to. It begins and ends with `/`. */
  readonly prefix: string;
}

/** Native library metadata. An encrypted library can be inspected but data operations refuse it. */
export interface SeafileLibraryType {
  /** Library ID. */
  readonly id: string;
  /** Library name. */
  readonly name: string;
  /** True when the library is encrypted. */
  readonly encrypted: boolean;
  /** Permission of the user on the library, such as `rw` or `r`. */
  readonly permission: string;
  /** Head commit ID of the library. */
  readonly head?: string;
}

/** Native file/directory identity; IDs are Seafile objects, not verified hashes of complete file bytes. */
export interface SeafileEntryType {
  /** File or directory ID. */
  readonly id: string;
  /** Name. */
  readonly name: string;
  /** Parent directory path. */
  readonly parent: string;
  /** Entry type. */
  readonly kind: "file" | "directory";
  /** Size in bytes, for a file. */
  readonly size?: number;
}

/** One native upload acknowledgement. Collisions can rename the created file. */
export interface SeafileReceiptType {
  /** File ID. */
  readonly id: string;
  /** File name that Seafile stored. */
  readonly name: string;
  /** Parent directory path. */
  readonly parent: string;
  /** Size in bytes. */
  readonly size: number;
}

/** Caller-owned streaming response; no stable revision or full hash proof is inferred. */
export interface SeafileDownloadType {
  /** The content bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** Number of bytes in the stream. */
  readonly size: number;
  /** The server reported these values. The client does not check them. */
  readonly evidence: "server-trusted";
}

/**
 * Options shared by every Seafile client call. Only `signal` exists now; aborting it cancels the request, and the
 * caller keeps the signal.
 */
export interface SeafileOperationType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Range, limits and cancellation for reading one Seafile file. */
export interface SeafileReadType extends SeafileOperationType {
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the file. */
  readonly length?: number;
}

/** Explicit user authority. Library-token authentication uses different routes and is outside this profile. */
export interface SeafileClientOptionsType {
  /** Base URL of the service. */
  readonly endpoint: string | URL;
  /** Library ID. */
  readonly library: string;
  /** API token, or a function that gives the token for one request URL. */
  readonly token: string | ((url: URL, signal?: AbortSignal) => string | Promise<string>);
  /** Origins and path prefixes that download links can have. */
  readonly downloadGrants?: readonly SeafileGrantType[];
  /** Origins and path prefixes that upload links can have. */
  readonly uploadGrants?: readonly SeafileGrantType[];
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly policy?: RequestPolicyType;
  /** Allow a plain `http:` endpoint. Default `false`, because credentials and data then travel without encryption. */
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB, at most SEAFILE_BUFFER_BYTES. Streaming downloads do not materialize whole objects. */
  readonly maxBytes?: number;
  /** Native directory listing has no cursor; refuse beyond this count, default10000/hard100000. */
  readonly maxEntries?: number;
  /** Credential-free download redirects only, default3/hard8; API and upload redirects always refuse. */
  readonly maxRedirects?: number;
}
