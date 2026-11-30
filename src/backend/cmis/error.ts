/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Native error status and a sanitized exception category. Foreign transport errors retain their original identity. */
export class CmisError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /** CMIS exception name from the response, when there is one. */
  readonly exception: string | undefined;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number, exception?: string) {
    super(`CMIS request failed with HTTP ${status}.`);
    this.name = "CmisError";
    this.status = status;
    this.exception = exception;
  }
}

/** A dispatched mutation lacks a complete validated receipt. Reconcile by object/folder ID; never blindly replay. */
export class CmisPublicationError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /** The mutation that was in progress. */
  readonly operation: "createDocument" | "setContent";
  /** Path or object ID that the mutation addressed. */
  readonly target: string;
  /**
   * Creates the error.
   * @param operation Operation that failed.
   * @param target Path or ID the operation used.
   * @param cause Failure that caused this error.
   */
  constructor(operation: "createDocument" | "setContent", target: string, cause: unknown) {
    super("CMIS mutation has no complete success acknowledgement.", { cause });
    this.name = "CmisPublicationError";
    this.operation = operation;
    this.target = target;
  }
}
