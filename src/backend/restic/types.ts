/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { ResticKindSchema, ResticObjectSchema } from "./client.ts";
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Named repository object class selected by the native kind schema. */
export type ResticKindType = z.infer<typeof ResticKindSchema>;

/** Validated config or complete hash-addressed native locator; no snapshot path is inferred. */
export type ResticObjectType = Readonly<z.infer<typeof ResticObjectSchema>>;

/** Safe native metadata is evidence from this server, not an immutable revision. */
export interface ResticStatType {
  /** Size of the object in bytes, as the server reported it. */
  readonly size: number;
}

/** V2 listing entries are complete native object names, not paths inside a snapshot. */
export interface ResticEntryType {
  /** Object ID: the hexadecimal SHA-256 of the object. */
  readonly id: string;
  /** Size of the object in bytes. */
  readonly size: number;
}

/** The caller consumes or cancels the returned stream. A partial extent carries no complete-object hash proof. */
export interface ResticDownloadType {
  /** Object bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** Size of the object in bytes, as the server reported it. */
  readonly size: number;
  /** The server reported these values. The client does not check them. */
  readonly evidence: "server-trusted";
}

/** Exact repository scope and borrowed network/hash capabilities, acquired only when the client is constructed. */
export interface ResticClientOptionsType {
  /** Base URL of the service. */
  readonly endpoint: string | URL;
  /** Returns the credential for one request URL. The client calls it for each request, so a credential can rotate. */
  readonly credentials?: (url: URL, signal?: AbortSignal) => string | undefined | Promise<string | undefined>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Web Crypto `digest` implementation for content hashes. */
  readonly subtle?: Pick<SubtleCrypto, "digest">;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly policy?: RequestPolicyType;
  /** Allow a plain `http:` endpoint. Default `false`, because credentials and data then travel without encryption. */
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB; applies to copied saves and materialized reads, not streaming downloads. */
  readonly maxBytes?: number;
  /** Defaults to 10000; native listing has no continuation protocol. */
  readonly maxEntries?: number;
}
