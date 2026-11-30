/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Unknown publication must be reconciled through the existing session, never blind creation. */
export class DrivePublicationError extends Error {
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("Drive mutation has no validated acknowledgement; reconcile before retrying.", { cause });
    this.name = "DrivePublicationError";
  }
}

/** HTTP failure messages intentionally exclude credential-bearing URLs and bodies. */
export class DriveError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`Google Drive request failed with HTTP ${status}.`);
    this.name = "DriveError";
    this.status = status;
  }
}
