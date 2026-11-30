/** The errors of `driver.ts`, which re-exports the public ones. @module */
/** A failed native mutation has no receipt proving rollback or publication. */
export class CloudflareKvPublicationError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("Workers KV mutation outcome is unknown; do not blindly replay it.", { cause });
    this.name = "CloudflareKvPublicationError";
  }
}
