/** The errors of `client.ts`, which re-exports the public ones. @module */
/** An attributable native error reply; untrusted reason text is deliberately omitted. Effects can still have occurred. */
export class MemcachedError extends Error {
  /** Reply type: `error` (unknown command), `client` (CLIENT_ERROR) or `server` (SERVER_ERROR). */
  readonly kind: "error" | "client" | "server";
  /** Creates the error. */
  constructor(kind: MemcachedError["kind"]) {
    super(`Memcached returned a native ${kind} error.`);
    this.name = "MemcachedError";
    this.kind = kind;
  }
}

/** Invalid framing, unrelated replies or local connection-state refusal. */
export class MemcachedProtocolError extends Error {
  /**
   * Creates the error.
   * @param message Message that explains the failure.
   */
  constructor(message: string) {
    super(message);
    this.name = "MemcachedProtocolError";
  }
}
