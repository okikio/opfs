/** The errors of `client.ts`, which re-exports the public ones. @module */
/** B2 service rejection. No request is automatically retried, including uploads. */
export class B2Error extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /** B2 error code from the response body. */
  readonly code: string;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number, code: string) {
    super(`B2 request failed: HTTP ${status} (${code}).`);
    this.name = "B2Error";
    this.status = status;
    this.code = code;
  }
}

/** A write was sent but no attributable valid success receipt was received. Inspect versions before retrying. */
export class B2PublicationError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("B2 publication outcome is unknown; do not blindly repeat the write.", { cause });
    this.name = "B2PublicationError";
  }
}
