/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/**
 * Acquisition transfers a fresh, exclusive AMQP transport positioned before
 * its protocol header. The adapter owns socket/TLS authentication, abort-aware
 * acquisition, and cleanup of late or partially acquired resources. close must
 * be idempotent and retire pending reads/writes. No socket is discovered here.
 */
export interface AmqpChannel {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly security: "tls" | "plaintext";
  /** Closes the connection. */
  close(): Promise<void>;
}

/** Credentials are privately captured; PLAIN authenticates only inside the selected transport. */
export interface AmqpOptionsType {
  readonly openChannel: (options: { readonly signal: AbortSignal }) => Promise<AmqpChannel>;
  readonly auth: { readonly user: string; readonly password: string };
  readonly vhost: string;
  /** Explicit permission for an unencrypted transport; default false. */
  readonly allowPlaintext?: boolean;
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
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly properties: Uint8Array<ArrayBuffer>;
  /** Channel-scoped uint64 decimal text; this auto-ack profile cannot acknowledge it later. */
  readonly deliveryTag: string;
  readonly redelivered: boolean;
  readonly exchange: string;
  readonly routingKey: string;
  /** Point-in-time server declaration, not a backlog-completeness guarantee. */
  readonly remaining: number;
}

/** Mandatory return and publisher confirmation are independent native observations. */
export interface AmqpReceiptType {
  readonly confirmation: "ack" | "nack";
  /** Native nack requeue bit is retained as data; it does not establish whether routing had partial effects. */
  readonly requeue: boolean;
  readonly returned?: {
    readonly code: number;
    readonly exchange: string;
    readonly routingKey: string;
    readonly bytes: Uint8Array<ArrayBuffer>;
    readonly properties: Uint8Array<ArrayBuffer>;
  };
}
