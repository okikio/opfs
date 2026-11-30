/** The errors of `client.ts`, which re-exports the public ones. @module */
/** HTTP failure retains status without copying token-bearing URLs or remote exception text. */
export class WebhdfsError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /** The operation that failed. */
  readonly operation: string;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   * @param operation Operation that failed.
   */
  constructor(status: number, operation: string) {
    super(`WebHDFS ${operation} failed with HTTP ${status}.`);
    this.name = "WebhdfsError";
    this.status = status;
    this.operation = operation;
  }
}

/** A successful HTTP response explicitly rejected a namespace operation with boolean=false.
 * The response does not identify a more specific reason, so no status or cause is fabricated.
 */
export class WebhdfsRejectionError extends Error {
  /** The operation that failed. */
  readonly operation: string;
  /**
   * Creates the error.
   * @param operation Operation that failed.
   */
  constructor(operation: string) {
    super(`WebHDFS ${operation} returned boolean false.`);
    this.name = "WebhdfsRejectionError";
    this.operation = operation;
  }
}

/** Mutation outcome is unknown. APPEND must never be blindly retried after this failure. */
export class WebhdfsPublicationError extends Error {
  /** The mutation that was in progress. */
  readonly operation: string;
  /**
   * Creates the error.
   * @param operation Operation that failed.
   * @param cause Failure that caused this error.
   */
  constructor(operation: string, cause: unknown) {
    super(`WebHDFS ${operation} has no complete acknowledgement; reconcile before retry.`, { cause });
    this.name = "WebhdfsPublicationError";
    this.operation = operation;
  }
}
