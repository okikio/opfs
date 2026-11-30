/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Protocol refusal or malformed response. Replies intentionally omit credentials. */
export class FtpError extends Error {
  /** FTP reply code, when the server sent one. */
  readonly code: number | undefined;
  /**
   * Creates the error.
   * @param message Message that explains the failure.
   */
  constructor(message: string, code?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "FtpError";
    this.code = code;
  }
}

/** STOR was dispatched but its completion could not be established. Do not retry blindly. */
export class FtpPublicationError extends Error {
  /** Creates the error. */
  constructor(options?: ErrorOptions) {
    super("FTP upload publication is unknown; inspect remote state before deciding how to recover.", options);
    this.name = "FtpPublicationError";
  }
}
