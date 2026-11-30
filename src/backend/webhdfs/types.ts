/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Per-target credentials are evaluated only after routing admission.
 * Redirected authentication query fields are stripped. A DataNode callback must
 * explicitly supply its own token/user context, even on the same origin.
 */
export interface WebhdfsAuthType {
  readonly headers?: HeadersInit;
  readonly query?: Readonly<Partial<Record<"user.name" | "doas" | "delegation", string>>>;
}

/** A configured protocol endpoint. Construction does no I/O or credential discovery. */
export interface WebhdfsClientOptionsType {
  readonly name?: string;
  /** NameNode HTTP(S) prefix, normally https://name.example/webhdfs/v1. */
  readonly endpoint: string | URL;
  /** HDFS path prefix, not a security sandbox against server-side aliases or changes. */
  readonly root?: string;
  /** Exact origins, including scheme and port. No NameNode or wildcard origin is implicitly allowed. */
  readonly dataOrigins: readonly string[];
  readonly auth?: (url: URL, target: "namenode" | "datanode") => WebhdfsAuthType | Promise<WebhdfsAuthType>;
  readonly fetch?: FetchType;
  readonly policy?: RequestPolicyType;
  /** Bounded materialized CREATE/APPEND payload; default 8 MiB. */
  readonly maxWriteBytes?: number;
  /** Per OPEN stream limit; default 1 GiB, independent of the driver's readFile limit. */
  readonly maxReadBytes?: number;
  readonly maxEntries?: number;
  readonly maxPages?: number;
}

/** Native status. SYMLINK entries remain visible to direct protocol callers. */
export interface WebhdfsEntryType {
  readonly name: string;
  readonly kind: "file" | "directory" | "link";
  readonly size: number;
  readonly lastModified: number;
}
