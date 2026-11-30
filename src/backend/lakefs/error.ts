/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Library-owned errors omit response text, physical addresses and credential-bearing URLs. */
export class LakefsError extends Error {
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
  readonly outcome = "unknown";
  readonly operation: string;
  readonly repository: string;
  readonly ref: string;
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
