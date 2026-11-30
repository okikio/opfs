/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { EtcdCursorSchema, EtcdHeaderSchema } from "./client.ts";
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Native header evidence is server-trusted and does not identify immutable retained content. */
export type EtcdHeaderType = Readonly<z.infer<typeof EtcdHeaderSchema>>;

/** Cursor prefix/start are standard base64 byte keys, revalidated against the caller's prefix before every request. */
export type EtcdCursorType = Readonly<z.infer<typeof EtcdCursorSchema>>;

/** Byte arrays are caller-owned copies; changing them does not change the retained cursor or native revision strings. */
export interface EtcdEntryType {
  readonly key: Uint8Array;
  readonly value: Uint8Array;
  readonly createRevision: string;
  readonly modRevision: string;
  readonly version: string;
  readonly lease: string;
}

/** A range at one selected revision. No implicit unbounded iteration, watch or lease lifetime is acquired. */
export interface EtcdPageType {
  readonly header: EtcdHeaderType;
  readonly revision: string;
  readonly entries: readonly EtcdEntryType[];
  readonly count: string;
  readonly next?: EtcdCursorType;
}

/** A single exact-key lookup distinguishes absence from an existing empty value. */
export interface EtcdGetType {
  readonly header: EtcdHeaderType;
  readonly entry: EtcdEntryType | null;
}

/** Condition failure is an acknowledged transaction outcome, not a transport failure or an automatic retry trigger. */
export interface EtcdReceiptType {
  readonly applied: boolean;
  readonly header: EtcdHeaderType;
}

/** Cancellation does not transfer ownership of injected transport or credentials. */
export interface EtcdOperationType {
  readonly signal?: AbortSignal;
}

/** Explicit historical selection can fail after native compaction. */
export interface EtcdReadType extends EtcdOperationType {
  readonly revision?: string;
}

/** Continuation pins the first page's revision; concurrent current writes do not silently change later pages. */
export interface EtcdListType extends EtcdOperationType {
  readonly limit?: number;
  readonly cursor?: EtcdCursorType;
}

/** Creation has no lease; replacement must explicitly preserve its current native lease or detach it. No lease is acquired/renewed. */
export type EtcdPutType =
  & EtcdOperationType
  & (
    | { readonly create: true; readonly modRevision?: never; readonly lease?: never }
    | { readonly modRevision: string; readonly lease: "preserve" | "none"; readonly create?: never }
  );

/** Delete exactly one key if its native modification revision still matches. */
export interface EtcdRemoveType extends EtcdOperationType {
  readonly modRevision: string;
}

/** One exact caller-owned gateway base; no cluster membership, username/password login or token discovery. */
export interface EtcdClientOptionsType {
  readonly endpoint: string | URL;
  readonly credentials?: (url: URL, signal?: AbortSignal) => string | undefined | Promise<string | undefined>;
  readonly fetch?: FetchType;
  readonly policy?: RequestPolicyType;
  readonly allowHttp?: boolean;
  /** Defaults to 1 MiB, capped by ETCD_VALUE_BYTES. Gateway JSON/control bodies are independently capped at8MiB. */
  readonly maxBytes?: number;
}
