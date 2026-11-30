/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { MemcachedExpirySchema } from "./client.ts";

/**
 * One clean exclusive connection. Successful acquisition transfers ownership.
 * The adapter owns routing, TLS/certificate policy and any external security;
 * this client implements neither SASL nor text authentication. close must be
 * idempotent and retire pending IO. Acquisition must honor abort and retire
 * partial or late connections itself; it must not transfer a live channel after cancellation.
 */
export interface MemcachedChannel {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  /** Closes the connection. */
  close(): Promise<void>;
}

/** Expiry does not prevent eviction; no application or server clock is acquired by the client. */
export type MemcachedExpiryType = Readonly<z.infer<typeof MemcachedExpirySchema>>;

/** Returned bytes are caller-owned copies. CAS identifies a native item state, not an immutable content version. */
export interface MemcachedEntryType {
  readonly key: string;
  readonly flags: number;
  readonly cas: string;
  readonly bytes: Uint8Array;
}

/** One native acknowledgement, without cache durability or publisher identity. */
export interface MemcachedReceiptType {
  readonly state: "stored" | "not-stored" | "exists" | "missing";
}

/** Operation cancellation adds to the connection lifetime signal and configured deadline. */
export interface MemcachedOperationType {
  readonly signal?: AbortSignal;
}

/** Every write replaces flags and expiry. Classic CAS has no expiry-preservation option. */
export type MemcachedPutType =
  & MemcachedOperationType
  & { readonly flags: number; readonly expiry: MemcachedExpiryType }
  & (
    | { readonly mode: "set" | "add"; readonly cas?: never }
    | { readonly mode: "cas"; readonly cas: string }
  );

/** All limits are local safety policies, independent of native item/connection/memory configuration. */
export interface MemcachedOptionsType {
  readonly openChannel: (options: { readonly signal: AbortSignal }) => Promise<MemcachedChannel>;
  readonly signal?: AbortSignal;
  /** Maximum acquisition or command duration, default 30 seconds. */
  readonly timeoutMs?: number;
  /** Maximum wait for the adapter's close, default five seconds. */
  readonly cleanupMs?: number;
  /** Materialized value ceiling, default and maximum 1 MiB. Server item overhead may lower its own limit. */
  readonly maxBytes?: number;
  /** Maximum individual incoming transport chunk, default 64 KiB and maximum 1 MiB. */
  readonly maxChunkBytes?: number;
  /** Maximum ASCII reply line, excluding CRLF, default 1024 and maximum 8192 bytes. */
  readonly maxLineBytes?: number;
}
