/** The errors of `client.ts`, which re-exports the public ones. @module */
import type { ResticObjectType } from "./types.ts";

/** Native response status, without credential-bearing request or response text in its message. */
export class ResticError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`Restic REST request failed with HTTP ${status}.`);
    this.name = "ResticError";
    this.status = status;
  }
}

/** A lost or refused dispatched acknowledgement cannot prove absence of effects; do not blindly retry. */
export class ResticPublicationError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /** The mutation that was in progress. */
  readonly operation: string;
  /** The object that the mutation addressed, when it is known. */
  readonly object: ResticObjectType | undefined;
  /**
   * Creates the error.
   * @param operation Operation that failed.
   * @param cause Failure that caused this error.
   */
  constructor(operation: string, object: ResticObjectType | undefined, cause: unknown) {
    super(`Restic REST ${operation} has no complete success acknowledgement.`, { cause });
    this.name = "ResticPublicationError";
    this.operation = operation;
    this.object = object === undefined ? undefined : Object.freeze({ ...object });
  }
}
