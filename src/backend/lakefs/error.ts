/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Library-owned errors omit response text, physical addresses and credential-bearing URLs. */
export class LakefsError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`lakeFS request failed with HTTP ${status}.`);
    this.name = "LakefsError";
    this.status = status;
  }
}

/** A dispatched mutation has no validated success receipt. Do not blindly retry it. */
export class LakefsPublicationError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /** The mutation that was in progress. */
  readonly operation: string;
  /** Repository name. */
  readonly repository: string;
  /** Branch that the mutation addressed. */
  readonly ref: string;
  /** Object path, when the mutation addressed one. */
  readonly path: string | undefined;
  /**
   * Creates the error.
   * @param operation Operation that failed.
   * @param path Path the operation used.
   * @param cause Failure that caused this error.
   */
  constructor(operation: string, repository: string, ref: string, path: string | undefined, cause: unknown) {
    super("lakeFS mutation has no complete success acknowledgement.", { cause });
    this.name = "LakefsPublicationError";
    this.operation = operation;
    this.repository = repository;
    this.ref = ref;
    this.path = path;
  }
}
