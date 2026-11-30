/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/**
 * A fresh exclusive NATS channel, initially positioned at the server INFO.
 * Acquisition transfers ownership. The adapter owns TCP/TLS negotiation,
 * certificate and peer authentication, abort-aware acquisition and late cleanup.
 * A negotiated TLS adapter must preserve the initial INFO for this client.
 * close is idempotent and retires pending IO. No runtime socket is discovered.
 */
export interface NatsChannel {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly security: "plaintext" | "tls";
  /** Closes the connection. */
  close(): Promise<void>;
}

/** Native CONNECT credentials, privately captured before asynchronous acquisition. No JWT/NKey signing is inferred. */
export type NatsAuthType =
  | { readonly token: string }
  | { readonly user: string; readonly password: string };

/** One operation owns one channel; there is no pooled subscription, reconnect or hidden retry. */
export interface NatsOptionsType {
  readonly openChannel: (options: { readonly signal: AbortSignal }) => Promise<NatsChannel>;
  readonly auth?: NatsAuthType;
  readonly signal?: AbortSignal;
  /** Whole acquisition, authentication and request deadline; default 30 seconds, maximum one day. */
  readonly timeoutMs?: number;
  /** Adapter retirement wait; default five seconds, maximum one minute. */
  readonly cleanupMs?: number;
  /** Materialized message limit; default and maximum 1 MiB. Headers have a separate 64 KiB cap. */
  readonly maxBytes?: number;
}

/**
 * Supply an exact unique reply subject under an inbox namespace your account
 * may subscribe to. Never reuse an inbox for another in-flight request. Subject
 * secrecy is not authentication: account permissions and the transport own trust.
 */
export interface NatsRequestType {
  readonly inbox: string;
  readonly signal?: AbortSignal;
}

/** Native deduplication is limited by the stream's configured window, not eternal exactly-once publication. */
export interface NatsPublishType extends NatsRequestType {
  readonly messageId?: string;
}

/** An attributed JetStream publish acknowledgement; sequence is canonical uint64 decimal text. */
export interface NatsReceiptType {
  readonly stream: string;
  readonly sequence: string;
  readonly duplicate: boolean;
}

/** A selected stored message; headers and payload are private inert byte copies, not an immutable storage revision. */
export interface NatsMessageType {
  readonly stream: string;
  readonly sequence: string;
  readonly subject: string;
  /** Raw server timestamp declaration with RFC3339 shape; no calendar validation or Date conversion. */
  readonly time: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly headers: Uint8Array<ArrayBuffer>;
}
