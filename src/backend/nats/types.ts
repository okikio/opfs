/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/**
 * A fresh exclusive NATS channel, initially positioned at the server INFO.
 * Acquisition transfers ownership. The adapter owns TCP/TLS negotiation,
 * certificate and peer authentication, abort-aware acquisition and late cleanup.
 * A negotiated TLS adapter must preserve the initial INFO for this client.
 * close is idempotent and retires pending IO. No runtime socket is discovered.
 */
export interface NatsChannel {
  /** Bytes that the server sends. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Bytes that the client sends to the server. */
  readonly writable: WritableStream<Uint8Array>;
  /** `tls` when the channel encrypts the connection, else `plaintext`. */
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
  /** Opens a byte channel to the server. The client owns the channel until it closes it. */
  readonly openChannel: (options: { readonly signal: AbortSignal }) => Promise<NatsChannel>;
  /** Credentials for CONNECT. Absent sends none. */
  readonly auth?: NatsAuthType;
  /** Cancels the operation. The caller keeps ownership of the signal. */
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
  /** Reply subject for the request. */
  readonly inbox: string;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Native deduplication is limited by the stream's configured window, not eternal exactly-once publication. */
export interface NatsPublishType extends NatsRequestType {
  /** Value of the `Nats-Msg-Id` header. JetStream uses it to find duplicate publishes. */
  readonly messageId?: string;
}

/** An attributed JetStream publish acknowledgement; sequence is canonical uint64 decimal text. */
export interface NatsReceiptType {
  /** Stream that stored the message. */
  readonly stream: string;
  /** Sequence number of the message in the stream, as a decimal string. */
  readonly sequence: string;
  /** True when JetStream found a duplicate message ID and did not store the message again. */
  readonly duplicate: boolean;
}

/** A selected stored message; headers and payload are private inert byte copies, not an immutable storage revision. */
export interface NatsMessageType {
  /** Stream of the message. */
  readonly stream: string;
  /** Sequence number of the message in the stream, as a decimal string. */
  readonly sequence: string;
  /** Subject of the message. */
  readonly subject: string;
  /** Raw server timestamp declaration with RFC3339 shape; no calendar validation or Date conversion. */
  readonly time: string;
  /** Message payload bytes. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** Message header bytes, as encoded. */
  readonly headers: Uint8Array<ArrayBuffer>;
}
