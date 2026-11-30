/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/**
 * A clean, exclusive binary subsystem channel, not an SSH session or raw TCP.
 * The application owns SSH host-key validation, authentication, cryptography,
 * window management and stderr/exit handling. close retires pending channel IO
 * without closing an independently borrowed parent SSH session.
 */
export interface SftpChannel {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  /** Closes the connection. */
  close(): Promise<void>;
}

/** Native v3 attributes are metadata, never immutable revision evidence. */
export interface SftpAttributesType {
  readonly kind: "file" | "directory" | "symlink" | "other" | "unknown";
  readonly size?: number;
  readonly uid?: number;
  readonly gid?: number;
  readonly permissions?: number;
  readonly accessed?: number;
  readonly modified?: number;
  readonly extended?: readonly { readonly name: Uint8Array; readonly data: Uint8Array }[];
}

/** A native filename and structured attributes; longname is never parsed. */
export interface SftpEntryType {
  readonly name: string;
  readonly attributes: SftpAttributesType;
}

/** EOF is true only after an explicit server EOF status, not a short DATA reply. */
export interface SftpReadType {
  readonly bytes: Uint8Array;
  readonly eof: boolean;
}

/** Each successful WRITE was acknowledged; this does not imply fsync or atomic publication. */
export interface SftpReceiptType {
  readonly at: number;
  readonly bytes: number;
}

/** Operation signals add to the client lifetime signal and operation deadline. */
export interface SftpOperationType {
  readonly signal?: AbortSignal;
}

/** Owned opaque server handle; callers cannot edit, forge or export its wire bytes. */
export interface SftpFile extends AsyncDisposable {
  readonly closed: boolean;
  /**
   * Reads the attributes of the open file.
   * @param options Cancellation for the request.
   */
  stat(options?: SftpOperationType): Promise<SftpAttributesType>;
  /**
   * Reads up to `length` bytes starting at byte `at`.
   * @param at Byte offset in the file.
   * @param length Largest number of bytes to read.
   * @param options Cancellation for the request.
   */
  read(at: number, length: number, options?: SftpOperationType): Promise<SftpReadType>;
  /**
   * Writes `bytes` starting at byte `at`.
   * @param at Byte offset in the file.
   * @param bytes The bytes to write.
   * @param options Cancellation for the request.
   */
  write(at: number, bytes: Uint8Array, options?: SftpOperationType): Promise<SftpReceiptType>;
  /**
   * Closes the file handle on the server.
   * @param options Cancellation for the request.
   */
  close(options?: SftpOperationType): Promise<void>;
}

/** Policy limits are implementation bounds, not negotiated server capabilities. */
export interface SftpOptionsType {
  /** Successful acquisition transfers ownership. Honor abort and dispose late/partial channels. */
  readonly openChannel: (
    options: { readonly subsystem: "sftp"; readonly signal: AbortSignal },
  ) => Promise<SftpChannel>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly cleanupMs?: number;
  readonly maxPacketBytes?: number;
  readonly maxChunkBytes?: number;
  readonly maxReadBytes?: number;
  readonly maxWriteBytes?: number;
  readonly maxPathBytes?: number;
  readonly maxListBytes?: number;
  readonly maxEntries?: number;
  readonly maxOpenFiles?: number;
  readonly maxRequests?: number;
}
