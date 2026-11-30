/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Native HTTP failure without capability URLs or response text in library-owned messages. */
export class SeafileError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`Seafile request failed with HTTP ${status}.`);
    this.name = "SeafileError";
    this.status = status;
  }
}
