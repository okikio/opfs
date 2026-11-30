/** The errors of `client.ts`, which re-exports the public ones. @module */
/** A known server status. Nonzero status can follow partial effects of earlier writes. */
export class SftpError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`SFTP server returned status ${status}.`);
    this.name = "SftpError";
    this.status = status;
  }
}

/** The channel failed to carry a valid, attributable v3 response. */
export class SftpProtocolError extends Error {
  /**
   * Creates the error.
   * @param message Message that explains the failure.
   */
  constructor(message: string) {
    super(message);
    this.name = "SftpProtocolError";
  }
}

/** A mutating OPEN/WRITE was dispatched without an attributable completion. */
export class SftpPublicationError extends Error {
  /** Creates the error. */
  constructor(options?: ErrorOptions) {
    super("SFTP mutation outcome is unknown; inspect remote state before deciding whether to retry.", options);
    this.name = "SftpPublicationError";
  }
}
