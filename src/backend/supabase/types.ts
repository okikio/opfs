/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/** Caller-owned authentication. A JWT is supplied without a Bearer prefix; apiKey is separate gateway context. */
export interface SupabaseCredentialsType {
  readonly accessToken?: string;
  readonly apiKey?: string;
}

/** Native metadata evidence. Internal UUID/version values are not a content hash or an immutable-source contract. */
export interface SupabaseInfoType {
  readonly bucket: string;
  readonly key: string;
  readonly id: string;
  readonly version?: string;
  readonly size: number;
  readonly etag?: string;
  readonly mediaType?: string;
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
  readonly offset: number;
  readonly limit: number;
  readonly items: readonly SupabaseEntryType[];
}

/** Matched native upload acknowledgement; no independent stored-byte proof or immutable revision is inferred. */
export interface SupabaseUploadType {
  readonly bucket: string;
  readonly key: string;
  readonly id?: string;
  readonly state: "acknowledged";
}

/** Acknowledged removed identity only. Requested but omitted keys remain unresolved, not implicitly absent/deleted. */
export interface SupabaseDeletedType {
  readonly key: string;
  readonly id: string;
  readonly version?: string;
}

/** Explicit native route. Public reads never acquire API credentials; signed reads use a separate method. */
export interface SupabaseReadOptionsType {
  readonly access: "authenticated" | "public";
  readonly at?: number;
  readonly length?: number;
  readonly signal?: AbortSignal;
}

/** Consume to EOF or await cancellation. Size is response-extent evidence, never a persistent snapshot declaration. */
export interface SupabaseDownloadType {
  readonly bytes: ReadableStream<Uint8Array>;
  readonly size?: number;
  readonly evidence: "server-trusted";
}
