/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/** Paths are mutable native addresses. These fields establish no immutable version or ID. */
export interface YandexResourceType {
  /** Path of the resource, such as `disk:/a/b.txt`. */
  readonly path: string;
  /** Name. */
  readonly name: string;
  /** Resource type. */
  readonly kind: "file" | "directory";
  /** Size in bytes, for a file. */
  readonly size?: number;
  /** MD5 of the file, as hexadecimal text. */
  readonly md5?: string;
  /** Content type of the object. */
  readonly mediaType?: string;
  /** Modification time, as the service reported it. */
  readonly modified?: string;
}

/** One native offset page; concurrent directory changes can make pagination omit entries. */
export interface YandexPageType {
  /** The directory. */
  readonly directory: YandexResourceType;
  /** Entries of this page. */
  readonly entries: readonly YandexResourceType[];
  /** Offset of this page in the list. */
  readonly offset: number;
  /** Largest number of entries on one page. */
  readonly limit: number;
  /** Number of entries in the directory. */
  readonly total: number;
}

/** Only the native operation route on the configured API authority may receive OAuth. */
export interface YandexOperationType {
  /** Operation ID. */
  readonly id: string;
  /** URL to read the status of the operation. */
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
  /** First byte to read. Default `0`. */
  readonly at?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Caller owns this stream and must consume or cancel it. */
export interface YandexDownloadType {
  /** The resource that was downloaded. */
  readonly resource: YandexResourceType;
  /** The content bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** Number of bytes in the stream. */
  readonly length: number;
  /** The server reported these values. The client does not check them. */
  readonly evidence: "server-trusted";
}
