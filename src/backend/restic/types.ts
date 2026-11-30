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
  readonly size: number;
}

/** V2 listing entries are complete native object names, not paths inside a snapshot. */
export interface ResticEntryType {
  readonly id: string;
  readonly size: number;
}

/** The caller consumes or cancels the returned stream. A partial extent carries no complete-object hash proof. */
export interface ResticDownloadType {
  readonly bytes: ReadableStream<Uint8Array>;
  readonly size: number;
  readonly evidence: "server-trusted";
}

/** Exact repository scope and borrowed network/hash capabilities, acquired only when the client is constructed. */
export interface ResticClientOptionsType {
  readonly endpoint: string | URL;
  readonly credentials?: (url: URL, signal?: AbortSignal) => string | undefined | Promise<string | undefined>;
  readonly fetch?: FetchType;
  readonly subtle?: Pick<SubtleCrypto, "digest">;
  readonly policy?: RequestPolicyType;
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB; applies to copied saves and materialized reads, not streaming downloads. */
  readonly maxBytes?: number;
  /** Defaults to 10000; native listing has no continuation protocol. */
  readonly maxEntries?: number;
}
