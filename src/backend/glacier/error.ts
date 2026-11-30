/**
 * Errors the Glacier client throws.
 *
 * @module
 */
import type { GlacierReceiptType } from "./types.ts";

/** A failed provider response retains its request identity; no credential or payload is copied into the error. */
export class GlacierError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /** Value of `x-amzn-RequestId`, when the response gave one. */
  readonly requestId: string | undefined;
  /** Error code from the response body, when there is one. */
  readonly code: string | undefined;
  /** Creates the error. */
  constructor(response: Response, code?: string) {
    super(`Glacier request failed with HTTP ${response.status}${code === undefined ? "" : ` (${code})`}.`);
    this.name = "GlacierError";
    this.status = response.status;
    this.requestId = response.headers.get("x-amzn-requestid") ?? undefined;
    this.code = code;
  }
}

/** A dispatched mutation may have succeeded even when its receipt was lost. A known receipt survives cleanup failure. */
export class GlacierPublicationError extends Error {
  /** The mutation that was in progress. */
  readonly operation: string;
  /** `unknown` when the result of the mutation is not known. `confirmed` when the mutation completed but a later step, such as cleanup, failed. */
  readonly outcome: "unknown" | "confirmed";
  /** The receipt of the mutation, when it is known. */
  readonly receipt: GlacierReceiptType | undefined;
  /**
   * Creates the error.
   * @param operation Operation that failed.
   * @param cause Failure that caused this error.
   */
  constructor(operation: string, cause: unknown, receipt?: GlacierReceiptType) {
    super(
      `Glacier ${operation} ${
        receipt === undefined
          ? "has an unknown publication outcome"
          : "returned a publication identity but validation or retirement failed"
      }.`,
      { cause },
    );
    this.name = "GlacierPublicationError";
    this.operation = operation;
    this.outcome = receipt === undefined ? "unknown" : "confirmed";
    this.receipt = receipt;
  }
}
