/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/**
 * Acquisition transfers a fresh, exclusive AMQP transport positioned before
 * its protocol header. The adapter owns socket/TLS authentication, abort-aware
 * acquisition, and cleanup of late or partially acquired resources. close must
 * be idempotent and retire pending reads/writes. No socket is discovered here.
 */
export interface AmqpChannel {
  /** Bytes that the server sends. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Bytes that the client sends to the server. */
  readonly writable: WritableStream<Uint8Array>;
  /** `tls` when the channel encrypts the connection, else `plaintext`. */
  readonly security: "tls" | "plaintext";
  /** Closes the connection. */
  close(): Promise<void>;
}

/** Credentials are privately captured; PLAIN authenticates only inside the selected transport. */
export interface AmqpOptionsType {
  /** Opens a byte channel to the broker. The client owns the channel until it closes it. */
  readonly openChannel: (options: { readonly signal: AbortSignal }) => Promise<AmqpChannel>;
  /** User name and password for SASL PLAIN. */
  readonly auth: { readonly user: string; readonly password: string };
  /** Virtual host to open. */
  readonly vhost: string;
  /** Explicit permission for an unencrypted transport; default false. */
  readonly allowPlaintext?: boolean;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Acquisition through terminal receipt and graceful close; default 30 seconds, maximum one day. */
  readonly timeoutMs?: number;
  /** Physical retirement wait, independent of operation abort; default five seconds, maximum one minute. */
  readonly cleanupMs?: number;
  /** Local materialized body policy, default and maximum 1 MiB. */
  readonly maxBytes?: number;
  /** Positive heartbeat proposal in seconds; default 60, maximum 3600. Native negotiation may lower it. */
  readonly heartbeat?: number;
}

/** A complete native message. Property bytes include flags and values, validated but left inert. */
export interface AmqpMessageType {
  /** Message body bytes. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** Content header properties, as encoded bytes. */
  readonly properties: Uint8Array<ArrayBuffer>;
  /** Channel-scoped uint64 decimal text; this auto-ack profile cannot acknowledge it later. */
  readonly deliveryTag: string;
  /** True when the broker delivered the message before. */
  readonly redelivered: boolean;
  /** Exchange that the message was published to. */
  readonly exchange: string;
  /** Routing key of the message. */
  readonly routingKey: string;
  /** Point-in-time server declaration, not a backlog-completeness guarantee. */
  readonly remaining: number;
}

/** Mandatory return and publisher confirmation are independent native observations. */
export interface AmqpReceiptType {
  /** `ack` when the broker confirmed the publish, `nack` when it refused it. */
  readonly confirmation: "ack" | "nack";
  /** Native nack requeue bit is retained as data; it does not establish whether routing had partial effects. */
  readonly requeue: boolean;
  /** The returned message, when the broker could not route a mandatory publish. */
  readonly returned?: {
    readonly code: number;
    readonly exchange: string;
    readonly routingKey: string;
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly properties: Uint8Array<ArrayBuffer>;
  };
}
