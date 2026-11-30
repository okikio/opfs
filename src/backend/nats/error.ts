/** The errors of `client.ts`, which re-exports the public ones. @module */
import type { NatsMessageType, NatsReceiptType } from "./types.ts";

/** A complete native refusal; server descriptions and credential text are not echoed. */
export class NatsError extends Error {
  /** Error code from the server or from JetStream. */
  readonly code: string;
  /** Creates the error. */
  constructor(code: string) {
    super("NATS/JetStream refused the operation.");
    this.name = "NatsError";
    this.code = code;
  }
}

/** A dispatched publication has no admitted attributable terminal acknowledgement. Never blindly retry it. */
export class NatsPublicationError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("JetStream publication outcome is unknown; reconcile before a new publication.", { cause });
    this.name = "NatsPublicationError";
  }
}

/** A complete result was admitted before cancellation or independent cleanup failed. Preserve it for recovery. */
export class NatsCompletionError extends Error {
  /** The receipt or message that arrived before the failure. */
  readonly receipt: NatsReceiptType | NatsMessageType;
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(receipt: NatsReceiptType | NatsMessageType, cause: unknown) {
    super("NATS/JetStream completed, but cancellation or channel cleanup failed.", { cause });
    this.name = "NatsCompletionError";
    this.receipt = receipt;
  }
}
