/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
/** Native object identity is a full lowercase SHA-256 hex digest plus exact safe-integer byte size. */
export interface LfsObjectType {
  /** Object ID: the SHA-256 of the content, as hexadecimal text. */
  readonly oid: string;
  /** Size of the object in bytes. */
  readonly size: number;
}

/** Unknown pointer records remain inert; no extension subprocess or transformation is discovered. */
export interface LfsFieldType {
  /** Field name. */
  readonly key: string;
  /** Field value. */
  readonly value: string;
}

/** Empty files pass through LFS unchanged; they are distinct from a three-line zero-size pointer. */
export type LfsPointerType = { readonly kind: "empty" } | {
  readonly kind: "pointer";
  readonly oid: string;
  readonly size: number;
  readonly fields: readonly LfsFieldType[];
};

/** Action URLs and header values are secret capabilities. Expiry is advisory server-relative evidence. */
export interface LfsActionType {
  /** URL of the action. */
  readonly href: string;
  /** Headers to send with the action. */
  readonly headers: Readonly<Record<string, string>>;
  /** Time when the action expires, in Unix milliseconds. */
  readonly expires?: number;
}

/** HTTP 200 batch envelopes can still contain an error for an individual requested object. */
export type LfsResultType =
  & LfsObjectType
  & ({ readonly state: "error"; readonly code: number } | {
    readonly state: "ready";
    readonly authenticated?: boolean;
    readonly download?: LfsActionType;
    readonly upload?: LfsActionType;
    readonly verify?: LfsActionType;
  });

/** The stream exposes bytes before full digest verification. Consume to EOF or cancel it. */
export interface LfsDownloadType extends LfsObjectType {
  /** The content bytes. The caller reads or cancels this stream. */
  readonly bytes: ReadableStream<Uint8Array>;
  /** The server reported these values. The client does not check them. */
  readonly evidence: "server-trusted";
}

/** Native existence/transfer evidence does not publish a Git ref or prove continued retention. */
export type LfsUploadType = LfsObjectType & {
  readonly state: "already-present" | "uploaded" | "verified";
};
