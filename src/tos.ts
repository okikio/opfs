/** Read one explicitly addressed object through the native Volcengine TOS API. @module */
import { openHttpSource } from "./http.ts";
import { readResponse } from "./response.ts";
import type { FetchType } from "./request.ts";
import type { ByteSourceType, SourceReadOptionsType } from "./source.ts";

export type { FetchType } from "./request.ts";
export type { ByteSourceType, SourceReadOptionsType } from "./source.ts";

/** Give the signer the exact URL and headers that the client will send. */
export interface TosReadRequestType {
  /** The HTTP method included in the canonical request. */
  readonly method: "HEAD" | "GET";
  /** Exact object URL including the encoded version selector, if present. */
  readonly url: string;
  /** A detached copy. Return authentication headers separately. */
  readonly headers: Headers;
  /** Borrowed cancellation for credential acquisition and signing. */
  readonly signal?: AbortSignal | null;
}

/** The application owns credentials, signing keys, and transport. */
export interface TosSourceOptionsType extends SourceReadOptionsType {
  /** Transport that honors the supplied signal and redirect policy. */
  readonly fetch: FetchType;
  /** Authenticate the finalized request using caller-owned credentials. */
  readonly sign: (request: TosReadRequestType) => HeadersInit | Promise<HeadersInit>;
  /** Restrict decoded bytes per exact range read. */
  readonly maxReadBytes?: number;
  /** Caller-supplied replay namespace, without credentials. */
  readonly identity?: string;
}

/**
 * Open a native virtual-hosted TOS object over HTTPS.
 *
 * The caller supplies the exact object URL, optionally with a native versionId selector.
 * HEAD obtains its extent and strong ETag. Each later GET carries If-Match and an exact
 * range. The signer runs after those fields are set. No redirects or automatic retries
 * occur in this profile.
 */
export async function openTosSource(input: string | URL, options: TosSourceOptionsType): Promise<ByteSourceType> {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.pathname === "/") {
    throw new TypeError("TOS requires an HTTPS object URL without embedded credentials or a fragment.");
  }
  const versions = url.searchParams.getAll("versionId");
  if (
    [...url.searchParams.keys()].some((key) => key !== "versionId") ||
    versions.length > 1 || versions[0] === ""
  ) {
    throw new TypeError("TOS only accepts one optional versionId query value.");
  }
  const { fetch, sign, signal, maxReadBytes, identity } = options;
  return await openHttpSource(url, {
    policy: { retries: 0 },
    ...(signal === undefined ? {} : { signal }),
    ...(maxReadBytes === undefined ? {} : { maxReadBytes }),
    ...(identity === undefined ? {} : { identity }),
    fetch: async (input, init) => {
      const method = init?.method;
      if (method !== "HEAD" && method !== "GET") throw new TypeError("Unsupported TOS source request.");
      const signal = init?.signal;
      signal?.throwIfAborted();
      const headers = new Headers(init?.headers);
      const signed = new Headers(
        await sign({
          method,
          url: String(input),
          headers: new Headers(headers),
          ...(signal === undefined ? {} : { signal }),
        }),
      );
      for (const [name, value] of signed) {
        if (
          name !== "authorization" && name !== "x-tos-date" && name !== "x-tos-security-token" &&
          name !== "x-tos-content-sha256"
        ) {
          throw new TypeError("The TOS signer may only return authentication headers.");
        }
        headers.set(name, value);
      }
      signal?.throwIfAborted();
      const response = await fetch(input, { ...init, headers, credentials: "omit", redirect: "error" });
      if (response.redirected) {
        return await readResponse(response, () => {
          throw new TypeError("TOS object request followed a redirect.");
        });
      }
      if (response.ok && versions[0] !== undefined && response.headers.get("x-tos-version-id") !== versions[0]) {
        return await readResponse(response, () => {
          throw new TypeError("TOS response did not confirm the requested object version.");
        });
      }
      return response;
    },
  });
}
