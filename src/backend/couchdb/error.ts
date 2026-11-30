/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Status-only error messages never echo server-controlled body text or credential-bearing URLs. */
export class CouchdbError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`CouchDB request failed with HTTP ${status}.`);
    this.name = "CouchdbError";
    this.status = status;
  }
}
