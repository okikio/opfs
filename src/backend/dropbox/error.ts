/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Only safe provider classification is exposed; bodies and credential-bearing arguments stay private. */
export class DropboxError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /** Error tag from the response body, when there is one. */
  readonly tag?: string;
  /** The offset that Dropbox expects, after an `incorrect_offset` error. */
  readonly correctOffset?: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number, tag?: string, correctOffset?: number) {
    super(`Dropbox request failed with HTTP ${status}.`);
    this.name = "DropboxError";
    this.status = status;
    if (tag !== undefined) this.tag = tag;
    if (correctOffset !== undefined) this.correctOffset = correctOffset;
  }
}

/** A dispatched mutation without its validated acknowledgement must not be blindly repeated. */
export class DropboxPublicationError extends Error {
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("Dropbox mutation has no validated acknowledgement; reconcile before retrying.", { cause });
    this.name = "DropboxPublicationError";
  }
}
