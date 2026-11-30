/** The errors of `mod.ts`, which re-exports the public ones. @module */
import type { LfsUploadType } from "./types.ts";

/** Sanitized HTTP or per-object status. Provider diagnostic bodies are not logged or echoed. */
export class LfsError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super(`Git LFS request failed: status ${status}.`);
    this.name = "LfsError";
    this.status = status;
  }
}

/** A mutation was dispatched without a delivered acknowledgment; do not blindly retry. */
export class LfsPublicationError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("Git LFS mutation outcome is unknown; reconcile before retrying.", { cause });
    this.name = "LfsPublicationError";
  }
}

/** Upload was acknowledged, but optional verification did not deliver a success acknowledgment. */
export class LfsVerificationError extends Error {
  /** The upload. The bytes were sent, but the verify action failed. */
  readonly upload: LfsUploadType;
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(upload: LfsUploadType, cause: unknown) {
    super("Git LFS upload was acknowledged, but verification failed.", { cause });
    this.name = "LfsVerificationError";
    this.upload = Object.freeze({ ...upload });
  }
}
