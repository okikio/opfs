/** The errors of `client.ts`, which re-exports the public ones. @module */
import type { KafkaMetadataType, KafkaOffsetType, KafkaPageType, KafkaReceiptType } from "./types.ts";

/** Any result that a Kafka call can return to `#call`. */
export type KafkaResultType = KafkaMetadataType | KafkaReceiptType | KafkaOffsetType | KafkaPageType;

/** A complete native refusal retains its numeric code and selected observation without echoing provider strings. */
export class KafkaError extends Error {
  /** The operation that failed. */
  readonly operation: string;
  /** Kafka error code. */
  readonly code: number;
  /** The response part that gave the error. */
  readonly observation: unknown;
  /**
   * Creates the error.
   * @param operation Operation that failed.
   */
  constructor(operation: string, code: number, observation?: unknown) {
    super("Kafka refused the selected operation.");
    this.name = "KafkaError";
    this.operation = operation;
    this.code = code;
    this.observation = observation;
  }
}

/** Produce was handed to the transport. Reconcile before retrying, including after a native nonzero response. */
export class KafkaOutcomeError extends Error {
  /** The service may or may not have applied the change. Read the current state before you try again. */
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("Kafka append outcome is unknown; reconcile before retrying.", { cause });
    this.name = "KafkaOutcomeError";
  }
}

/** A parsed result survived a later cancellation or retirement failure. Retain it for recovery. */
export class KafkaCompletionError extends Error {
  /** The result that arrived before the failure. */
  readonly receipt: KafkaResultType;
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(receipt: KafkaResultType, cause: unknown) {
    super("Kafka returned a known result, but channel retirement or cancellation failed.", { cause });
    this.name = "KafkaCompletionError";
    this.receipt = receipt;
  }
}
