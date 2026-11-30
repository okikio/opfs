/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Provider HTTP failure messages omit registry credentials and redirect URLs. */
export class OciError extends Error {
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`OCI registry request failed with HTTP ${status}.`);
    this.name = "OciError";
    this.status = status;
  }
}
