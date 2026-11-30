/** The errors of `client.ts`, which re-exports the public ones. @module */
/** HTTP failure retaining request identity without token-bearing messages. */
export class SwiftError extends Error {
  /** HTTP status of the response. */
  readonly status: number;
  /** Value of `X-Trans-Id`, when the response gave one. */
  readonly requestId: string | undefined;
  /** Creates the error. */
  constructor(response: Response) {
    super(`Swift request failed with HTTP ${response.status}.`);
    this.name = "SwiftError";
    this.status = response.status;
    this.requestId = response.headers.get("x-trans-id") ?? response.headers.get("x-openstack-request-id") ?? undefined;
  }
}

/** A dispatched PUT has no attributable acknowledgement. A later HEAD cannot prove which writer published. */
export class SwiftPublicationError extends Error {
  /** Object name that the mutation addressed. */
  readonly key: string;
  /**
   * Creates the error.
   * @param key Key the operation used.
   * @param cause Failure that caused this error.
   */
  constructor(key: string, cause: unknown) {
    super("Swift publication has no validated acknowledgement; do not blindly replay it.", { cause });
    this.name = "SwiftPublicationError";
    this.key = key;
  }
}
