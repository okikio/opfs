/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/** Caller-owned authentication. A JWT is supplied without a Bearer prefix; apiKey is separate gateway context. */
export interface SupabaseCredentialsType {
  /** User access token, sent as a bearer token. */
  readonly accessToken?: string;
  /** Project API key, sent in the `apikey` header. */
  readonly apiKey?: string;
}

/** Native metadata evidence. Internal UUID/version values are not a content hash or an immutable-source contract. */
export interface SupabaseInfoType {
  /** Bucket name. */
  readonly bucket: string;
  /** Object key. */
  readonly key: string;
  /** Object ID. */
  readonly id: string;
  /** Version of the object, when the service reports it. */
  readonly version?: string;
  /** Size in bytes. */
  readonly size: number;
  /** ETag of the object. */
  readonly etag?: string;
  /** Content type of the object. */
  readonly mediaType?: string;
  /** Metadata of the object. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Native list-v1 prefixes are placeholders, not zero-byte objects. Names are relative direct-child names. */
export type SupabaseEntryType = { readonly kind: "prefix"; readonly name: string } | {
  readonly kind: "object";
  readonly name: string;
  readonly id: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
};

/** Native offset page evidence. A full page does not establish that another page exists. */
export interface SupabasePageType {
  /** Offset of this page in the list. */
  readonly offset: number;
  /** Largest number of items on one page. */
  readonly limit: number;
  /** Items of this page. */
  readonly items: readonly SupabaseEntryType[];
}

/** Matched native upload acknowledgement; no independent stored-byte proof or immutable revision is inferred. */
export interface SupabaseUploadType {
  /** Bucket name. */
  readonly bucket: string;
  /** Object key. */
  readonly key: string;
  /** Object ID, when the service reported it. */
  readonly id?: string;
  /** The service acknowledged the upload. */
  readonly state: "acknowledged";
}

/** Acknowledged removed identity only. Requested but omitted keys remain unresolved, not implicitly absent/deleted. */
export interface SupabaseDeletedType {
  /** Object key. */
  readonly key: string;
  /** Object ID. */
  readonly id: string;
  /** Version of the object, when the service reported it. */
  readonly version?: string;
}

/** Explicit native route. Public reads never acquire API credentials; signed reads use a separate method. */
export interface SupabaseReadOptionsType {
  /** `authenticated` reads through the authenticated endpoint, `public` reads a public bucket without credentials. */
  readonly access: "authenticated" | "public";
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Consume to EOF or await cancellation. Size is response-extent evidence, never a persistent snapshot declaration. */
export interface SupabaseDownloadType {
  /** The content bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** Size in bytes, when the response gave it. */
  readonly size?: number;
  /** The server reported these values. The client does not check them. */
  readonly evidence: "server-trusted";
}
