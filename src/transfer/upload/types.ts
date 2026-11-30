/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { UploadLimitsSchema, UploadSessionSchema } from "./mod.ts";

/** Validated recognized limits. Unknown dictionary members and parameters remain inert. */
export type UploadLimitsType = z.infer<typeof UploadLimitsSchema>;

/** The descriptor identifies a resource, not its source bytes, authentication or confirmed publication. */
export type UploadSessionType = z.infer<typeof UploadSessionSchema>;

/** Per-operation cancellation composes with every ancestor owner. */
export interface UploadRequestOptionsType {
  readonly signal?: AbortSignal;
}

/** Known representation metadata belongs to the initial target request, never to append requests. */
export interface UploadCreateOptionsType extends UploadRequestOptionsType {
  readonly method: "POST" | "PUT";
  readonly size: number;
  readonly type?: string;
}

/** Parsed HEAD state. Missing optional fields are not invented from the local descriptor. */
export interface UploadStatusType {
  readonly offset: number;
  readonly length?: number;
  readonly terminal?: boolean;
  readonly limits?: UploadLimitsType;
}

/** The target answered; this is neither a success flag nor a storage publication proof. Body bytes are caller-owned. */
export interface UploadReceiptType {
  readonly terminal: true;
  readonly status: number;
  readonly target: string;
  readonly upload?: string;
  /** Fetch-normalized header pairs, not the original wire field-line layout. */ readonly headers:
    readonly (readonly [string, string])[];
  readonly body: Uint8Array;
}

/** An initial target may answer immediately instead of offering an upload resource. */
export type UploadCreateType = { readonly kind: "created"; readonly session: UploadSessionType } | {
  readonly kind: "terminal";
  readonly receipt: UploadReceiptType;
};

/** An incomplete 2xx acknowledges the entire chunk; an early target response is a different outcome. */
export type UploadAppendType = { readonly kind: "ack"; readonly offset: number } | {
  readonly kind: "terminal";
  readonly receipt: UploadReceiptType;
};

/** Existing local acknowledgement is an assertion from the caller's durable checkpoint, not a content digest. */
export interface UploadOpenOptionsType extends UploadRequestOptionsType {
  readonly acknowledgedOffset?: number;
}

/** Borrowed session owner; one operation at a time. Reopening does not fence another process. */
export interface UploadResource {
  readonly session: UploadSessionType;
  readonly limits: UploadLimitsType;
  /**
   * Asks the server how many bytes the upload has stored.
   * @param options Cancellation for the request.
   */
  status(options?: UploadRequestOptionsType): Promise<UploadStatusType>;
  /**
   * Appends `bytes` at `offset` and returns the server's receipt.
   * @param offset Byte offset where the bytes start. It must equal the stored size.
   * @param bytes The bytes to append.
   * @param options Cancellation for the request.
   */
  append(offset: number, bytes: Uint8Array, options?: UploadRequestOptionsType): Promise<UploadAppendType>;
  /** Requires an acknowledged EOF in this wrapper. A reopened wrapper first needs status(). */ finish(
    options?: UploadRequestOptionsType,
  ): Promise<UploadReceiptType>;
  /** A successful DELETE is a cancellation-request acknowledgement, not proof of byte deletion or target removal. */ cancel(
    options?: UploadRequestOptionsType,
  ): Promise<{ readonly requested: true; readonly status: number }>;
}
