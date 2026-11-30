/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Per-target credentials are evaluated only after routing admission.
 * Redirected authentication query fields are stripped. A DataNode callback must
 * explicitly supply its own token/user context, even on the same origin.
 */
export interface WebhdfsAuthType {
  /** Extra request headers. */
  readonly headers?: HeadersInit;
  /** Extra query parameters for authentication. */
  readonly query?: Readonly<Partial<Record<"user.name" | "doas" | "delegation", string>>>;
}

/** A configured protocol endpoint. Construction does no I/O or credential discovery. */
export interface WebhdfsClientOptionsType {
  /** Name of the client, for inspection. */
  readonly name?: string;
  /** NameNode HTTP(S) prefix, normally https://name.example/webhdfs/v1. */
  readonly endpoint: string | URL;
  /** HDFS path prefix, not a security sandbox against server-side aliases or changes. */
  readonly root?: string;
  /** Exact origins, including scheme and port. No NameNode or wildcard origin is implicitly allowed. */
  readonly dataOrigins: readonly string[];
  /** Returns the authentication values for one request URL. `target` tells whether the request goes to the NameNode or a DataNode. */
  readonly auth?: (url: URL, target: "namenode" | "datanode") => WebhdfsAuthType | Promise<WebhdfsAuthType>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly policy?: RequestPolicyType;
  /** Bounded materialized CREATE/APPEND payload; default 8 MiB. */
  readonly maxWriteBytes?: number;
  /** Per OPEN stream limit; default 1 GiB, independent of the driver's readFile limit. */
  readonly maxReadBytes?: number;
  /** Largest number of entries that one list returns. */
  readonly maxEntries?: number;
  /** Largest number of pages that one list reads. */
  readonly maxPages?: number;
}

/** Native status. SYMLINK entries remain visible to direct protocol callers. */
export interface WebhdfsEntryType {
  /** File name, from `pathSuffix`. */
  readonly name: string;
  /** Entry type. */
  readonly kind: "file" | "directory" | "link";
  /** Size in bytes. */
  readonly size: number;
  /** Modification time, in Unix milliseconds. */
  readonly lastModified: number;
}
