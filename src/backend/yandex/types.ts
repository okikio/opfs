/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/** Paths are mutable native addresses. These fields establish no immutable version or ID. */
export interface YandexResourceType {
  readonly path: string;
  readonly name: string;
  readonly kind: "file" | "directory";
  readonly size?: number;
  readonly md5?: string;
  readonly mediaType?: string;
  readonly modified?: string;
}

/** One native offset page; concurrent directory changes can make pagination omit entries. */
export interface YandexPageType {
  readonly directory: YandexResourceType;
  readonly entries: readonly YandexResourceType[];
  readonly offset: number;
  readonly limit: number;
  readonly total: number;
}

/** Only the native operation route on the configured API authority may receive OAuth. */
export interface YandexOperationType {
  readonly id: string;
  readonly href: string;
}

/** Completion acknowledges the service's operation, not atomic tree or revision semantics. */
export type YandexMutationType =
  | {
    readonly state: "completed";
    readonly path: string;
    readonly from?: string;
    readonly acknowledgment: "http-201" | "http-204";
  }
  | {
    readonly state: "pending";
    readonly path: string;
    readonly from?: string;
    readonly operation: YandexOperationType;
    readonly acknowledgment: "http-202";
  };

/** Upload202 has no documented operation link, so it must not be promoted to completed. */
export type YandexUploadType =
  | { readonly state: "created"; readonly path: string; readonly size: number; readonly acknowledgment: "http-201" }
  | { readonly state: "pending"; readonly path: string; readonly size: number; readonly acknowledgment: "http-202" };

/** Extent validation is separate from provider-verified immutable source identity. */
export interface YandexReadOptionsType {
  readonly at?: number;
  readonly length?: number;
  readonly signal?: AbortSignal;
}

/** Caller owns this stream and must consume or cancel it. */
export interface YandexDownloadType {
  readonly resource: YandexResourceType;
  readonly bytes: ReadableStream<Uint8Array>;
  readonly length: number;
  readonly evidence: "server-trusted";
}
