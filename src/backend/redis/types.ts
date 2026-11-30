/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { RedisExpirySchema } from "./client.ts";

/**
 * A newly connected, exclusive RESP2 channel with no pending commands, tracking
 * or Pub/Sub mode. Acquisition transfers ownership. The adapter owns routing,
 * TLS, certificates and peer authentication; this client does not discover sockets.
 * close must be idempotent and retire pending IO. Acquisition must honor abort
 * and retire partial or late connections rather than return them after cancellation.
 */
export interface RedisChannel {
  /** Bytes that the server sends. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Bytes that the client sends to the server. */
  readonly writable: WritableStream<Uint8Array>;
  /** Closes the connection. */
  close(): Promise<void>;
}

/** Expiry is not protection against eviction, administrative changes or persistence loss. */
export type RedisExpiryType = Readonly<z.infer<typeof RedisExpirySchema>>;

/** One operation adds cancellation to the connection lifetime and configured deadline. */
export interface RedisOperationType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** A native SET condition; every call explicitly chooses its TTL behavior. */
export interface RedisPutType extends RedisOperationType {
  /** Write condition: `any` always writes, `absent` writes only a new key (NX), `present` writes only an existing key (XX). */
  readonly mode: "any" | "absent" | "present";
  /** What happens to the TTL of the key. See `RedisExpiryType`. */
  readonly expiry: RedisExpiryType;
}

/** Native SET acknowledgement; not-stored is a failed NX/XX condition, not a transport failure. */
export interface RedisReceiptType {
  /** `stored` when SET wrote the value, `not-stored` when the NX or XX condition failed. */
  readonly state: "stored" | "not-stored";
}

/** One PTTL observation, with a lossless decimal millisecond count; it does not pin a value or guarantee survival. */
export type RedisTtlType =
  | { readonly state: "missing" }
  | { readonly state: "persistent" }
  | { readonly state: "remaining"; readonly milliseconds: string };

/** Explicit native AUTH bytes, copied before acquisition. Local limits are 4 KiB for password and 1 KiB for username. */
export interface RedisAuthType {
  /** Omitted selects password-only AUTH; supplied bytes are a literal native username. */
  readonly username?: Uint8Array;
  /** Password bytes for AUTH. */
  readonly password: Uint8Array;
}

/** Local policy limits do not change the provider's own key, value, memory or database configuration. */
export interface RedisOptionsType {
  /** Opens a byte channel to the server. The client owns the channel until it closes it. */
  readonly openChannel: (options: { readonly signal: AbortSignal }) => Promise<RedisChannel>;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Credentials for AUTH. Absent sends no AUTH command. */
  readonly auth?: RedisAuthType;
  /** Explicit SELECT database index, 0 to 65535; omitted leaves the new connection's native database 0. */
  readonly database?: number;
  /** Maximum acquisition/initialization or command duration, default 30 seconds and maximum one day. */
  readonly timeoutMs?: number;
  /** Maximum adapter close wait, default five seconds and maximum one minute. */
  readonly cleanupMs?: number;
  /** Materialized value limit, default and maximum 1 MiB. Empty values are supported. */
  readonly maxBytes?: number;
  /** Binary key limit, default and maximum 1 KiB. The empty binary key is valid. */
  readonly maxKeyBytes?: number;
  /** Incoming chunk ceiling, default 64 KiB and maximum 1 MiB. */
  readonly maxChunkBytes?: number;
  /** Reply line ceiling excluding CRLF, default 1024 and maximum 8192 bytes. */
  readonly maxLineBytes?: number;
}
