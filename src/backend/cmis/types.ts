/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Integer and decimal property values retain exact JSON numeric spelling as strings. Datetimes are safe epoch milliseconds. */
export type CmisScalarType = string | boolean | number;

/** Standard, non-succinct property. Null means unset; an empty multi-value list remains distinct. */
export interface CmisPropertyType {
  readonly id: string;
  readonly type: "id" | "string" | "uri" | "html" | "boolean" | "integer" | "decimal" | "datetime";
  readonly cardinality: "single" | "multi";
  readonly values: readonly CmisScalarType[] | null;
}

/** Native properties retain versions, change tokens, filing and checked-out state without path projection. */
export interface CmisObjectType {
  readonly id: string;
  readonly name: string;
  readonly baseType: string;
  readonly properties: Readonly<Record<string, CmisPropertyType>>;
}

/** Discovery URLs are inert data. They do not grant credential forwarding or replace configured endpoints. */
export interface CmisRepositoryType {
  readonly id: string;
  readonly root: string;
  readonly repositoryUrl: string;
  readonly rootUrl: string;
  readonly version: string;
  readonly contentUpdates: "anytime" | "pwconly" | "none";
}

/** One bounded offset page. Mutable repository changes can reorder later pages. */
export interface CmisPageType {
  readonly objects: readonly CmisObjectType[];
  readonly more: boolean;
  readonly next?: number;
  readonly total?: number;
}

/** Cancellation does not transfer ownership of Fetch or credential capabilities. */
export interface CmisOperationType {
  readonly signal?: AbortSignal;
}

/** Explicit paging prevents an unbounded repository traversal. */
export interface CmisListType extends CmisOperationType {
  readonly skip?: number;
  readonly limit?: number;
}

/** Versioning is an explicit native choice; repositories can refuse unsupported choices or permissions. */
export interface CmisCreateType extends CmisOperationType {
  readonly versioningState: "none" | "major" | "minor" | "checkedout";
  readonly mediaType?: string;
}

/** A native change token is an opaque mutation condition, not a content digest or read validator. */
export interface CmisReplaceType extends CmisOperationType {
  readonly changeToken: string;
  readonly mediaType?: string;
}

/** Exact caller-granted API endpoints. No repository/account discovery or cookie session is acquired. */
export interface CmisClientOptionsType {
  readonly repository: string;
  readonly repositoryUrl: string | URL;
  readonly rootUrl: string | URL;
  readonly credentials?: (url: URL, signal?: AbortSignal) => HeadersInit | undefined | Promise<HeadersInit | undefined>;
  readonly fetch?: FetchType;
  readonly policy?: RequestPolicyType;
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB, capped by CMIS_BUFFER_BYTES; applied before copying uploads and while reading payloads. */
  readonly maxBytes?: number;
}
