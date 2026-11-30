/** The errors of `client.ts`, which re-exports the public ones. @module */
/** A framed native error reply; untrusted server reason text and credentials are not copied into the error. */
export class RedisError extends Error {
  readonly code: "ERR" | "NOAUTH" | "WRONGPASS" | "NOPERM" | "WRONGTYPE" | "OOM" | "READONLY" | "OTHER";
  /** Creates the error. */
  constructor(code: RedisError["code"]) {
    super(`Redis/Valkey returned a native ${code} error.`);
    this.name = "RedisError";
    this.code = code;
  }
}

/** Invalid framing, unrelated replies or local connection-state refusal. */
export class RedisProtocolError extends Error {
  /**
   * Creates the error.
   * @param message Message that explains the failure.
   */
  constructor(message: string) {
    super(message);
    this.name = "RedisProtocolError";
  }
}

/** A mutation was dispatched without an attributable terminal reply. Repeating it can change a different key state. */
export class RedisPublicationError extends Error {
  readonly outcome = "unknown";
  readonly operation: "put" | "remove";
  /**
   * Creates the error.
   * @param operation Operation that failed.
   * @param cause Failure that caused this error.
   */
  constructor(operation: RedisPublicationError["operation"], cause: unknown) {
    super("Redis/Valkey mutation outcome is unknown; reconcile before considering a new mutation.", { cause });
    this.name = "RedisPublicationError";
    this.operation = operation;
  }
}
