/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/** An acquired connection. close must retire pending reads/writes and be idempotent. */
export interface FtpSocket {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  /** Concrete connected network address, not a hostname to resolve again. */
  readonly peerAddress: string;
  /** Closes the socket. */
  close(): Promise<void>;
}

/** A verified TLS connection and adapter-private resumption/binding context. */
export interface FtpSecureSocketType {
  readonly socket: FtpSocket;
  readonly context: unknown;
}

/**
 * Explicit runtime capability. No runtime modules or credentials are discovered.
 * connect and secure must honor abort, including disposing late connections or
 * protected sockets produced after cancellation. secure owns certificate/hostname
 * validation and data-channel binding to controlSecurity.
 * Successful secure transfers socket ownership; failure leaves it with caller.
 */
export interface FtpTransport {
  /** Opens a TCP connection to the server. */
  connect(
    options: { readonly host: string; readonly port: number; readonly signal: AbortSignal },
  ): Promise<FtpSocket>;
  /** Upgrades a connection to TLS. Leave it out when the transport has no TLS. */
  secure?(
    socket: FtpSocket,
    options: {
      readonly serverName: string;
      readonly role: "control" | "data";
      readonly controlSecurity?: unknown;
      readonly signal: AbortSignal;
    },
  ): Promise<FtpSecureSocketType>;
}

/** Safety policy is local, not a promise made by the FTP server. */
export interface FtpOptionsType {
  readonly host: string;
  readonly port?: number;
  readonly mode: "plain" | "explicit-tls";
  readonly username: string;
  readonly password: string;
  readonly transport: FtpTransport;
  /** Entire operation, including idle download consumers. Default 30 seconds. */
  readonly timeoutMs?: number;
  /** Maximum wait for each owned socket close. Default 5 seconds. */
  readonly cleanupMs?: number;
  readonly maxReplyBytes?: number;
  readonly maxLineBytes?: number;
  readonly maxChunkBytes?: number;
  readonly maxUploadBytes?: number;
  readonly maxListBytes?: number;
  readonly maxEntries?: number;
  readonly signal?: AbortSignal;
}

/** Standard MLSx facts; names are literal server names, never virtual paths. */
export interface FtpEntryType {
  readonly name: string;
  readonly type: string;
  readonly size?: number;
  readonly modify?: string;
  readonly unique?: string;
  readonly facts: Readonly<Record<string, string>>;
}

/** A server completion receipt, without content identity or durability claims. */
export interface FtpReceiptType {
  readonly bytes: number;
  readonly code: 226 | 250;
}

/** A suffix download; early cancellation retires its entire control session. */
export interface FtpRead {
  readonly stream: ReadableStream<Uint8Array>;
  readonly done: Promise<FtpReceiptType>;
  /**
   * Stops the download and closes its data connection.
   * @param reason Why the download stopped.
   */
  cancel(reason?: unknown): Promise<void>;
}
