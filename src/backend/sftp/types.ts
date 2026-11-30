/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
/**
 * A clean, exclusive binary subsystem channel, not an SSH session or raw TCP.
 * The application owns SSH host-key validation, authentication, cryptography,
 * window management and stderr/exit handling. close retires pending channel IO
 * without closing an independently borrowed parent SSH session.
 */
export interface SftpChannel {
  /** Bytes that the server sends. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Bytes that the client sends to the server. */
  readonly writable: WritableStream<Uint8Array>;
  /** Closes the connection. */
  close(): Promise<void>;
}

/** Native v3 attributes are metadata, never immutable revision evidence. */
export interface SftpAttributesType {
  /** Entry type from the permissions. */
  readonly kind: "file" | "directory" | "symlink" | "other" | "unknown";
  /** Size in bytes. */
  readonly size?: number;
  /** Owner user ID. */
  readonly uid?: number;
  /** Owner group ID. */
  readonly gid?: number;
  /** Permission bits, with the file type. */
  readonly permissions?: number;
  /** Access time, in Unix seconds. */
  readonly accessed?: number;
  /** Modification time, in Unix seconds. */
  readonly modified?: number;
  /** Extended attributes, as name and data bytes. */
  readonly extended?: readonly { readonly name: Uint8Array; readonly data: Uint8Array }[];
}

/** A native filename and structured attributes; longname is never parsed. */
export interface SftpEntryType {
  /** File name. */
  readonly name: string;
  /** Attributes of the file. */
  readonly attributes: SftpAttributesType;
}

/** EOF is true only after an explicit server EOF status, not a short DATA reply. */
export interface SftpReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** True when the server reported the end of the file. */
  readonly eof: boolean;
}

/** Each successful WRITE was acknowledged; this does not imply fsync or atomic publication. */
export interface SftpReceiptType {
  /** Offset of the write. */
  readonly at: number;
  /** Bytes that the server acknowledged. */
  readonly bytes: number;
}

/** Operation signals add to the client lifetime signal and operation deadline. */
export interface SftpOperationType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Owned opaque server handle; callers cannot edit, forge or export its wire bytes. */
export interface SftpFile extends AsyncDisposable {
  /** True after the file handle was closed. */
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
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Time limit of one request, in milliseconds. */
  readonly timeoutMs?: number;
  /** Time limit to close handles after a failure, in milliseconds. */
  readonly cleanupMs?: number;
  /** Largest SFTP packet, in bytes. */
  readonly maxPacketBytes?: number;
  /** Largest chunk of one read or write request, in bytes. */
  readonly maxChunkBytes?: number;
  /** Largest total of bytes for one read, in bytes. */
  readonly maxReadBytes?: number;
  /** Largest total of bytes for one write, in bytes. */
  readonly maxWriteBytes?: number;
  /** Largest path, in bytes. */
  readonly maxPathBytes?: number;
  /** Largest directory listing, in bytes. */
  readonly maxListBytes?: number;
  /** Largest number of entries that one list returns. */
  readonly maxEntries?: number;
  /** Largest number of open file handles. */
  readonly maxOpenFiles?: number;
  /** Largest number of requests in flight. */
  readonly maxRequests?: number;
}
