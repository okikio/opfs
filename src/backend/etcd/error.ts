/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Native HTTP refusal without echoing foreign error bodies, keys, values or tokens. */
export class EtcdError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`etcd gateway request failed with HTTP ${status}.`);
    this.name = "EtcdError";
    this.status = status;
  }
}
