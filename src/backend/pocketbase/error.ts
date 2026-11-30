/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Sanitized native HTTP status; server diagnostics and token URLs are not echoed. */
export class PocketbaseError extends Error {
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`PocketBase request failed: status ${status}.`);
    this.name = "PocketbaseError";
    this.status = status;
  }
}

/** A dispatched record mutation did not deliver a valid acknowledgement. Reconcile before retrying. */
export class PocketbasePublicationError extends Error {
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("PocketBase mutation outcome is unknown; reconcile the record before retrying.", { cause });
    this.name = "PocketbasePublicationError";
  }
}
