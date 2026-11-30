/**
 * Option, receipt and page types for the Glacier client.
 *
 * @module
 */
import {
  type GlacierCredentialsType,
  type GlacierJobType,
  type GlacierPartType,
  type GlacierUploadType,
} from "./schema.ts";
import type { FetchType, RequestPolicyType } from "../../client/request.ts";
import type { ByteSource } from "../../source.ts";

/**
 * Glacier credentials, or a function that returns them. A function is called again for each request attempt, so
 * rotated or refreshed credentials take effect without a new client.
 */
export type GlacierCredentialSourceType =
  | GlacierCredentialsType
  | (() => GlacierCredentialsType | PromiseLike<GlacierCredentialsType>);

/** Operations borrow cancellation; stopping a request cannot cancel a remote retrieval job. */
export interface GlacierOperationOptionsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** No Fetch, crypto, credential, or clock capability is acquired implicitly. */
export interface GlacierOptionsType {
  /** Base URL of the service. */
  readonly endpoint: string | URL;
  /** AWS account ID, or `-` for the account of the credentials. */
  readonly account: string;
  /** Vault name. */
  readonly vault: string;
  /** AWS Region of the vault, such as `us-east-1`. */
  readonly region: string;
  /** Gives the SigV4 credentials. See `GlacierCredentialSourceType`. */
  readonly credentials: GlacierCredentialSourceType;
  /** Fetch implementation that the client borrows for every request. */
  readonly fetch: FetchType;
  /** Web Crypto implementation for the cryptographic operations. */
  readonly subtle: SubtleCrypto;
  /** Returns the current time for the SigV4 signature. */
  readonly now: () => Date;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly requestPolicy?: RequestPolicyType;
  /** Allocation ceiling, default 16 MiB; separate from the provider's part limit. */
  readonly maxBodyBytes?: number;
}

/** Retains the completed job and its original archive coordinate. Availability may expire even though identity is stable. */
export interface GlacierOutputSource extends ByteSource {
  /** The retrieval job. */
  readonly job: GlacierJobType;
  /** Byte offset of the job output in the archive, or `null` for an inventory job. */
  readonly archiveOffset: number | null;
}

/** Opaque receipt must be persisted by the application; descriptions cannot recover a lost ID. */
export interface GlacierReceiptType {
  /** Archive or upload ID. */
  readonly id: string;
  /** Value of the `Location` header. */
  readonly location: string;
  /** Value of `x-amzn-RequestId`, when the response gave one. */
  readonly requestId?: string;
}

/** Native multipart listings retain their nullable terminal marker. */
export interface GlacierPartsType {
  /** Parts of this page. */
  readonly parts: readonly GlacierPartType[];
  /** Marker of the next page, or `null` when this page is the last one. */
  readonly marker: string | null;
}

/** Native upload listing is metadata only; it does not prove a completed publication. */
export interface GlacierUploadsType {
  /** Uploads of this page. */
  readonly uploads: readonly GlacierUploadType[];
  /** Marker of the next page, or `null` when this page is the last one. */
  readonly marker: string | null;
}
