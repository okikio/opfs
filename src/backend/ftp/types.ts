/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/** An acquired connection. close must retire pending reads/writes and be idempotent. */
export interface FtpSocket {
  /** Bytes that the server sends. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Bytes that the client sends to the server. */
  readonly writable: WritableStream<Uint8Array>;
  /** Concrete connected network address, not a hostname to resolve again. */
  readonly peerAddress: string;
  /** Closes the socket. */
  close(): Promise<void>;
}

/** A verified TLS connection and adapter-private resumption/binding context. */
export interface FtpSecureSocketType {
  /** The socket after the TLS upgrade. */
  readonly socket: FtpSocket;
  /** Private TLS session context of the transport. The client gives it back to the transport when it opens a data connection, for session resumption. */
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
  /** Host name or address of the server. */
  readonly host: string;
  /** Control port. Default `21`. */
  readonly port?: number;
  /** `plain` for no encryption, `explicit-tls` for AUTH TLS. */
  readonly mode: "plain" | "explicit-tls";
  /** User name for USER. */
  readonly username: string;
  /** Password for PASS. */
  readonly password: string;
  /** Opens the control and data sockets. The client owns each socket until it closes it. */
  readonly transport: FtpTransport;
  /** Entire operation, including idle download consumers. Default 30 seconds. */
  readonly timeoutMs?: number;
  /** Maximum wait for each owned socket close. Default 5 seconds. */
  readonly cleanupMs?: number;
  /** Largest server reply, in bytes. */
  readonly maxReplyBytes?: number;
  /** Largest reply line, in bytes. */
  readonly maxLineBytes?: number;
  /** Largest chunk of a data transfer, in bytes. */
  readonly maxChunkBytes?: number;
  /** Largest upload, in bytes. */
  readonly maxUploadBytes?: number;
  /** Largest directory listing, in bytes. */
  readonly maxListBytes?: number;
  /** Largest number of entries that one listing returns. */
  readonly maxEntries?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Standard MLSx facts; names are literal server names, never virtual paths. */
export interface FtpEntryType {
  /** Entry name. */
  readonly name: string;
  /** Value of the MLSD `type` fact, such as `file` or `dir`. */
  readonly type: string;
  /** Size in bytes, from the `size` fact. */
  readonly size?: number;
  /** Modification time from the `modify` fact, as written. */
  readonly modify?: string;
  /** Value of the `unique` fact, when the server gives one. */
  readonly unique?: string;
  /** All facts of the MLSD line. */
  readonly facts: Readonly<Record<string, string>>;
}

/** A server completion receipt, without content identity or durability claims. */
export interface FtpReceiptType {
  /** Bytes that the transfer moved. */
  readonly bytes: number;
  /** Final reply code: `226` or `250`. */
  readonly code: 226 | 250;
}

/** A suffix download; early cancellation retires its entire control session. */
export interface FtpRead {
  /** File bytes. The caller reads or cancels this stream. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Settles with the final reply after the transfer completed. */
  readonly done: Promise<FtpReceiptType>;
  /**
   * Stops the download and closes its data connection.
   * @param reason Why the download stopped.
   */
  cancel(reason?: unknown): Promise<void>;
}
