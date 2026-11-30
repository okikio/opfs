/** The errors of `client.ts`, which re-exports the public ones. @module */
/** Sanitized service failure; arbitrary injected capability errors retain caller-owned context. */
export class YandexError extends Error {
  readonly status: number;
  /**
   * Creates the error.
   * @param status HTTP status the service returned.
   */
  constructor(status: number) {
    super("Yandex Disk request failed.");
    this.name = "YandexError";
    this.status = status;
  }
}

/** Dispatch occurred without a delivered trustworthy receipt. Reconcile before another mutation. */
export class YandexPublicationError extends Error {
  readonly outcome = "unknown";
  /**
   * Creates the error.
   * @param cause Failure that caused this error.
   */
  constructor(cause: unknown) {
    super("Yandex Disk mutation outcome is unknown; reconcile before retrying.", { cause });
    this.name = "YandexPublicationError";
  }
}
