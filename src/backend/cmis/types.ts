/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Integer and decimal property values retain exact JSON numeric spelling as strings. Datetimes are safe epoch milliseconds. */
export type CmisScalarType = string | boolean | number;

/** Standard, non-succinct property. Null means unset; an empty multi-value list remains distinct. */
export interface CmisPropertyType {
  /** Property ID, such as `cmis:name`. */
  readonly id: string;
  /** Property type. */
  readonly type: "id" | "string" | "uri" | "html" | "boolean" | "integer" | "decimal" | "datetime";
  /** `single` for one value, `multi` for a list. */
  readonly cardinality: "single" | "multi";
  /** Values of the property, or `null` when it has no value. */
  readonly values: readonly CmisScalarType[] | null;
}

/** Native properties retain versions, change tokens, filing and checked-out state without path projection. */
export interface CmisObjectType {
  /** Object ID. */
  readonly id: string;
  /** Object name from `cmis:name`. */
  readonly name: string;
  /** Base type ID, such as `cmis:document`. */
  readonly baseType: string;
  /** Properties by property ID. */
  readonly properties: Readonly<Record<string, CmisPropertyType>>;
}

/** Discovery URLs are inert data. They do not grant credential forwarding or replace configured endpoints. */
export interface CmisRepositoryType {
  /** Repository ID. */
  readonly id: string;
  /** Object ID of the root folder. */
  readonly root: string;
  /** Repository URL of the browser binding. */
  readonly repositoryUrl: string;
  /** Root folder URL of the browser binding. */
  readonly rootUrl: string;
  /** CMIS version that the repository supports. */
  readonly version: string;
  /** When the repository lets a client change document content. */
  readonly contentUpdates: "anytime" | "pwconly" | "none";
}

/** One bounded offset page. Mutable repository changes can reorder later pages. */
export interface CmisPageType {
  /** Objects of this page. */
  readonly objects: readonly CmisObjectType[];
  /** True when more objects follow. */
  readonly more: boolean;
  /** Skip count of the next page, when more objects follow. */
  readonly next?: number;
  /** Number of objects in the whole list, when the repository reports it. */
  readonly total?: number;
}

/** Cancellation does not transfer ownership of Fetch or credential capabilities. */
export interface CmisOperationType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Explicit paging prevents an unbounded repository traversal. */
export interface CmisListType extends CmisOperationType {
  /** Number of objects to skip. Default `0`. */
  readonly skip?: number;
  /** Largest number of objects on one page. */
  readonly limit?: number;
}

/** Versioning is an explicit native choice; repositories can refuse unsupported choices or permissions. */
export interface CmisCreateType extends CmisOperationType {
  /** Versioning state of the new document. */
  readonly versioningState: "none" | "major" | "minor" | "checkedout";
  /** Content type of the document. */
  readonly mediaType?: string;
}

/** A native change token is an opaque mutation condition, not a content digest or read validator. */
export interface CmisReplaceType extends CmisOperationType {
  /** Change token of the document. The write fails when the document changed. */
  readonly changeToken: string;
  /** Content type of the document. */
  readonly mediaType?: string;
}

/** Exact caller-granted API endpoints. No repository/account discovery or cookie session is acquired. */
export interface CmisClientOptionsType {
  /** Repository ID. */
  readonly repository: string;
  /** Repository URL of the browser binding. */
  readonly repositoryUrl: string | URL;
  /** Root folder URL of the browser binding. */
  readonly rootUrl: string | URL;
  /** Returns the credential for one request URL. The client calls it for each request, so a credential can rotate. */
  readonly credentials?: (url: URL, signal?: AbortSignal) => HeadersInit | undefined | Promise<HeadersInit | undefined>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly policy?: RequestPolicyType;
  /** Allow a plain `http:` endpoint. Default `false`, because credentials and data then travel without encryption. */
  readonly allowHttp?: boolean;
  /** Defaults to 8 MiB, capped by CMIS_BUFFER_BYTES; applied before copying uploads and while reading payloads. */
  readonly maxBytes?: number;
}
