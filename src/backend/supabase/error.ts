/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Sanitized native HTTP failure. Server diagnostics and capability URLs are not echoed. */
export class SupabaseError extends Error {
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`Supabase Storage request failed: status ${status}.`);
    this.name = "SupabaseError";
    this.status = status;
  }
}

/** A dispatched object mutation did not deliver a valid acknowledgement. Reconcile before retrying. */
export class SupabasePublicationError extends Error {
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("Supabase Storage mutation outcome is unknown; reconcile before retrying.", { cause });
    this.name = "SupabasePublicationError";
  }
}
