/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Firebase credentials are not Google Cloud IAM credentials. Omit tokens for anonymous Rules requests. */
export interface FirebaseCredentialsType {
  /** Firebase Auth ID token, sent as a bearer token. */
  readonly idToken?: string;
  /** App Check token, sent in the `X-Firebase-AppCheck` header. */
  readonly appCheckToken?: string;
}

/** The caller owns Firebase authentication, App Check, Fetch, cancellation and account continuity. */
export interface FirebaseOptionsType {
  /** Storage bucket name, such as `project.appspot.com`. */
  readonly bucket: string;
  /** Base URL of the service. */
  readonly endpoint?: string | URL;
  /** Returns the tokens for one request URL. The client calls it for each request, so tokens can rotate. */
  readonly credentials?: (
    url: URL,
    signal?: AbortSignal,
  ) => FirebaseCredentialsType | PromiseLike<FirebaseCredentialsType>;
  /** Firebase app ID, sent in the `X-Firebase-GMPID` header. */
  readonly appId?: string;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly request?: RequestPolicyType;
  /** Explicit local emulator HTTP opt-in. No environment discovery is performed. */
  readonly allowHttp?: boolean;
  /** Largest download or upload body, in bytes. */
  readonly maxBytes?: number;
  /** Largest number of pages that one list reads. */
  readonly maxPages?: number;
  /** Largest number of entries that one list returns. */
  readonly maxEntries?: number;
}

/** Native object metadata. Generation values remain canonical decimal strings, never ETags or rounded numbers. */
export interface FirebaseMetadataType {
  /** Bucket name. */
  readonly bucket: string;
  /** Object name. */
  readonly name: string;
  /** Size in bytes. */
  readonly size: number;
  /** Generation of the object data. */
  readonly generation: string;
  /** Generation of the object metadata. */
  readonly metageneration: string;
  /** Content type. */
  readonly contentType?: string;
  /** MD5 of the object, Base64 encoded, when the service reports it. */
  readonly md5Hash?: string;
  /** Time of the last update, as the service reported it. */
  readonly updated?: string;
  /** Custom metadata. */
  readonly customMetadata?: Readonly<Record<string, string>>;
}

/** Writable metadata is deliberately separate from server-owned identity and generation. */
export interface FirebaseWriteMetadataType {
  /** Content type. */
  readonly contentType?: string;
  /** `Cache-Control` value. */
  readonly cacheControl?: string;
  /** `Content-Disposition` value. */
  readonly contentDisposition?: string;
  /** `Content-Encoding` value. */
  readonly contentEncoding?: string;
  /** `Content-Language` value. */
  readonly contentLanguage?: string;
  /** Custom metadata. */
  readonly customMetadata?: Readonly<Record<string, string>>;
}

/** Native list references do not imply that every object is returned or that pages form a snapshot. */
export interface FirebaseListType {
  /** Object names of this page. */
  readonly items: readonly string[];
  /** Prefixes of this page, for a delimiter list. */
  readonly prefixes: readonly string[];
  /** Token of the next page. Absent when this page is the last one. */
  readonly nextPageToken?: string;
}

/** Finite byte selection. Zero length is local and does not prove object existence. */
export interface FirebaseReadOptionsType {
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Caller must consume or cancel bytes; metadata and media requests are not an atomic version snapshot. */
export interface FirebaseDownloadType {
  /** Metadata of the object. */
  readonly metadata: FirebaseMetadataType;
  /** The content bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** Number of bytes in the stream. */
  readonly length: number;
  /** The server reported these values. The client does not check them. */
  readonly evidence: "server-trusted";
}

/** Caller-owned session authority, not an immutable file identity or a durable publication receipt. */
export interface FirebaseSessionType {
  /** URL of the resumable upload session. */
  readonly url: string;
  /** Bucket name. */
  readonly bucket: string;
  /** Object name. */
  readonly name: string;
  /** Total size of the upload in bytes. */
  readonly size: number;
}

/** Query-final proves native session finality without supplying final object metadata. */
export interface FirebaseStatusType {
  /** `active` while the upload continues, `final` when it is complete. */
  readonly state: "active" | "final";
  /** Bytes that the service acknowledged. */
  readonly offset: number;
  /** Total size of the upload in bytes. */
  readonly size: number;
  /** The values come from the upload status query. */
  readonly evidence: "session-status";
}

/** Only a final upload response can carry this matched object metadata receipt. */
export type FirebaseUploadType = FirebaseStatusType | {
  readonly state: "published";
  readonly metadata: FirebaseMetadataType;
  readonly evidence: "metadata-receipt";
};
