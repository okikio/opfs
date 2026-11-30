/** The errors of `client.ts`, which re-exports the public ones. @module */
/** A dispatched mutation has uncertain or partial effects; retry requires application reconciliation. */
export class WebdavPublicationError extends Error {
  /** The mutation that was in progress. */
  readonly operation: string;
  /**
   * Creates the error.
   * @param operation Operation that failed.
   * @param cause Failure that caused this error.
   */
  constructor(operation: string, cause: unknown) {
    super(`WebDAV ${operation} has no complete success acknowledgement.`, { cause });
    this.name = "WebdavPublicationError";
    this.operation = operation;
  }
}
