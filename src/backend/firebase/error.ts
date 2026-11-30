/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Sanitized HTTP failure. Arbitrary injected errors may still contain caller-owned secrets. */
export class FirebaseError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`Firebase Storage request failed: HTTP ${status}.`);
    this.name = "FirebaseError";
    this.status = status;
  }
}

/** Dispatch did not deliver a validated receipt; reconcile explicitly rather than blindly retrying. */
export class FirebasePublicationError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("Firebase Storage mutation outcome is unknown; reconcile before retrying.", { cause });
    this.name = "FirebasePublicationError";
  }
}
