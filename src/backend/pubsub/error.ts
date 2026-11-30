/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Sanitized native HTTP error. Foreign response text is never embedded in library-owned errors. */
export class PubsubError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`Pub/Sub request failed with HTTP ${status}.`);
    this.name = "PubsubError";
    this.status = status;
  }
}

/** Publish, pull, ack and deadline changes all mutate service state. A dispatched request without its complete receipt must not be blindly repeated. */
export class PubsubOutcomeError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /** The operation that was in progress. */
  readonly operation: "publish" | "pull" | "acknowledge" | "modifyAckDeadline";
  /** Topic or subscription name that the operation addressed. */
  readonly resource: string;
  /**
   * Creates the error.
   * @param operation Operation that failed.
   * @param cause Failure that caused this error.
   */
  constructor(operation: PubsubOutcomeError["operation"], resource: string, cause: unknown) {
    super(
      "Pub/Sub operation outcome is unknown; reconcile delivery/application state before deciding whether to repeat.",
      { cause },
    );
    this.name = "PubsubOutcomeError";
    this.operation = operation;
    this.resource = resource;
  }
}
