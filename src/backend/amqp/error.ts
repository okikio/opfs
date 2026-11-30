/** The errors of `client.ts`, which re-exports the public ones. @module */
import type { AmqpMessageType, AmqpReceiptType } from "./types.ts";

/** Native refusal metadata without potentially private reply text. */
export class AmqpError extends Error {
  /** AMQP reply code. */
  readonly code: number;
  /** Class ID of the method that failed. */
  readonly classId: number;
  /** Method ID of the method that failed. */
  readonly methodId: number;
  /** Creates the error. */
  constructor(code: number, classId: number, methodId: number) {
    super("AMQP peer refused the connection or channel.");
    this.name = "AmqpError";
    this.code = code;
    this.classId = classId;
    this.methodId = methodId;
  }
}

/** A mutating method was admitted to the transport without a complete selected receipt. Never blindly retry. */
export class AmqpOutcomeError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /** The method that was in progress. */
  readonly operation: "publish" | "take";
  /** A complete mandatory return observed before the terminal confirmation was lost. It is not a confirmation. */
  readonly returned: AmqpReceiptType["returned"];
  /**
   * Creates the error.
   * @param operation Operation that failed.
   * @param cause Failure that caused this error.
   */
  constructor(operation: "publish" | "take", cause: unknown, returned?: AmqpReceiptType["returned"]) {
    super("AMQP operation outcome is unknown; publication or dequeue may already have occurred.", { cause });
    this.name = "AmqpOutcomeError";
    this.operation = operation;
    this.returned = returned;
  }
}

/** Complete result retained when later cancellation, graceful close, or physical retirement fails. */
export class AmqpCompletionError extends Error {
  /** The receipt or message that arrived before the failure, or `null`. */
  readonly receipt: AmqpReceiptType | AmqpMessageType | null;
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(receipt: AmqpReceiptType | AmqpMessageType | null, cause: unknown) {
    super("AMQP produced a complete result, but terminal cleanup failed.", { cause });
    this.name = "AmqpCompletionError";
    this.receipt = receipt;
  }
}
