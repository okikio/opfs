/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Firebase credentials are not Google Cloud IAM credentials. Omit tokens for anonymous Rules requests. */
export interface FirebaseCredentialsType {
  readonly idToken?: string;
  readonly appCheckToken?: string;
}

/** The caller owns Firebase authentication, App Check, Fetch, cancellation and account continuity. */
export interface FirebaseOptionsType {
  readonly bucket: string;
  readonly endpoint?: string | URL;
  readonly credentials?: (
    url: URL,
    signal?: AbortSignal,
  ) => FirebaseCredentialsType | PromiseLike<FirebaseCredentialsType>;
  readonly appId?: string;
  readonly fetch?: FetchType;
  readonly request?: RequestPolicyType;
  /** Explicit local emulator HTTP opt-in. No environment discovery is performed. */
  readonly allowHttp?: boolean;
  readonly maxBytes?: number;
  readonly maxPages?: number;
  readonly maxEntries?: number;
}

/** Native object metadata. Generation values remain canonical decimal strings, never ETags or rounded numbers. */
export interface FirebaseMetadataType {
  readonly bucket: string;
  readonly name: string;
  readonly size: number;
  readonly generation: string;
  readonly metageneration: string;
  readonly contentType?: string;
  readonly md5Hash?: string;
  readonly updated?: string;
  readonly customMetadata?: Readonly<Record<string, string>>;
}

/** Writable metadata is deliberately separate from server-owned identity and generation. */
export interface FirebaseWriteMetadataType {
  readonly contentType?: string;
  readonly cacheControl?: string;
  readonly contentDisposition?: string;
  readonly contentEncoding?: string;
  readonly contentLanguage?: string;
  readonly customMetadata?: Readonly<Record<string, string>>;
}

/** Native list references do not imply that every object is returned or that pages form a snapshot. */
export interface FirebaseListType {
  readonly items: readonly string[];
  readonly prefixes: readonly string[];
  readonly nextPageToken?: string;
}

/** Finite byte selection. Zero length is local and does not prove object existence. */
export interface FirebaseReadOptionsType {
  readonly at?: number;
  readonly length?: number;
  readonly signal?: AbortSignal;
}

/** Caller must consume or cancel bytes; metadata and media requests are not an atomic version snapshot. */
export interface FirebaseDownloadType {
  readonly metadata: FirebaseMetadataType;
  readonly bytes: ReadableStream<Uint8Array>;
  readonly length: number;
  readonly evidence: "server-trusted";
}

/** Caller-owned session authority, not an immutable file identity or a durable publication receipt. */
export interface FirebaseSessionType {
  readonly url: string;
  readonly bucket: string;
  readonly name: string;
  readonly size: number;
}

/** Query-final proves native session finality without supplying final object metadata. */
export interface FirebaseStatusType {
  readonly state: "active" | "final";
  readonly offset: number;
  readonly size: number;
  readonly evidence: "session-status";
}

/** Only a final upload response can carry this matched object metadata receipt. */
export type FirebaseUploadType = FirebaseStatusType | {
  readonly state: "published";
  readonly metadata: FirebaseMetadataType;
  readonly evidence: "metadata-receipt";
};
