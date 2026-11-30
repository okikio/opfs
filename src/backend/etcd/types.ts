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
  /** Key bytes of the entry. */
  readonly key: Uint8Array;
  /** Value bytes of the entry. An empty array is an existing empty value. */
  readonly value: Uint8Array;
  /** Revision of the cluster when the key was created, as a decimal string. */
  readonly createRevision: string;
  /** Revision of the cluster when the key was last changed, as a decimal string. */
  readonly modRevision: string;
  /** Number of changes to the key since it was created, as a decimal string. */
  readonly version: string;
  /** ID of the lease that the key is attached to, or `"0"` when there is none. */
  readonly lease: string;
}

/** A range at one selected revision. No implicit unbounded iteration, watch or lease lifetime is acquired. */
export interface EtcdPageType {
  /** Response header of the cluster. */
  readonly header: EtcdHeaderType;
  /** Revision that the range was read at, as a decimal string. */
  readonly revision: string;
  /** Entries of this page, in key order. */
  readonly entries: readonly EtcdEntryType[];
  /** Number of keys in the whole range, as a decimal string. */
  readonly count: string;
  /** Position of the next page. Absent when this page is the last one. */
  readonly next?: EtcdCursorType;
}

/** A single exact-key lookup distinguishes absence from an existing empty value. */
export interface EtcdGetType {
  /** Response header of the cluster. */
  readonly header: EtcdHeaderType;
  /** The entry, or `null` when the key does not exist. */
  readonly entry: EtcdEntryType | null;
}

/** Condition failure is an acknowledged transaction outcome, not a transport failure or an automatic retry trigger. */
export interface EtcdReceiptType {
  /** True when the compare condition held and the transaction applied the change. */
  readonly applied: boolean;
  /** Response header of the cluster. */
  readonly header: EtcdHeaderType;
}

/** Cancellation does not transfer ownership of injected transport or credentials. */
export interface EtcdOperationType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Explicit historical selection can fail after native compaction. */
export interface EtcdReadType extends EtcdOperationType {
  /** Revision to read at, as a decimal string. Absent reads the current revision. An old revision fails after compaction. */
  readonly revision?: string;
}

/** Continuation pins the first page's revision; concurrent current writes do not silently change later pages. */
export interface EtcdListType extends EtcdOperationType {
  /** Largest number of entries on one page. */
  readonly limit?: number;
  /** Position from an earlier page. Absent starts at the first key. */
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
  /** Expected modification revision. The key is removed only when its current revision is the same. */
  readonly modRevision: string;
}

/** One exact caller-owned gateway base; no cluster membership, username/password login or token discovery. */
export interface EtcdClientOptionsType {
  /** Base URL of the service. */
  readonly endpoint: string | URL;
  /** Returns the credential for one request URL. The client calls it for each request, so a credential can rotate. */
  readonly credentials?: (url: URL, signal?: AbortSignal) => string | undefined | Promise<string | undefined>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly policy?: RequestPolicyType;
  /** Allow a plain `http:` endpoint. Default `false`, because credentials and data then travel without encryption. */
  readonly allowHttp?: boolean;
  /** Defaults to 1 MiB, capped by ETCD_VALUE_BYTES. Gateway JSON/control bodies are independently capped at8MiB. */
  readonly maxBytes?: number;
}
