/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Service and HTTP failures expose numeric categories, never raw response text or capability URLs. */
export class PcloudError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /** pCloud `result` code, when the response gave one. */
  readonly result: string | undefined;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number, result?: string) {
    super("pCloud request failed.");
    this.name = "PcloudError";
    this.status = status;
    this.result = result;
  }
}

/** Dispatch occurred but no trustworthy final receipt reached the caller. Do not retry blindly. */
export class PcloudPublicationError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("pCloud mutation outcome is unknown; reconcile it before retrying.", { cause });
    this.name = "PcloudPublicationError";
  }
}
