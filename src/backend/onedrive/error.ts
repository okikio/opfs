/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Native failure excludes provider URLs, tokens and response bodies from the message. */
export class OnedriveError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`Microsoft Graph drive request failed with HTTP ${status}.`);
    this.name = "OnedriveError";
    this.status = status;
  }
}

/** A dispatched mutation lacks a validated acknowledgement. Later metadata cannot attribute that write. */
export class OnedrivePublicationError extends Error {
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("OneDrive mutation has no validated acknowledgement; reconcile without blind replay.", { cause });
    this.name = "OnedrivePublicationError";
  }
}
