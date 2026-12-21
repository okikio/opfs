/** Internal transport for signed HEAD and conditional range GET requests. @module */
import { openHttpSource } from "./backend/http/client.ts";
import { readResponse } from "./client/response.ts";
import type { FetchType } from "./client/request.ts";
import type { ByteSource, SourceReadOptionsType } from "./source.ts";

/** Give the signer the exact URL and headers that the client will send. */
export interface SignedReadRequestType {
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
export interface SignedSourceOptionsType extends SourceReadOptionsType {
  /** Transport that honors the supplied signal and redirect policy. */
  readonly fetch: FetchType;
  /** Authenticate the finalized request using caller-owned credentials. */
  readonly sign: (request: SignedReadRequestType) => HeadersInit | Promise<HeadersInit>;
  /** Restrict decoded bytes per exact range read. */
  readonly maxReadBytes?: number;
  /** Caller-supplied replay namespace, without credentials. */
  readonly identity?: string;
}

/** Keep each provider's authentication and response rules separate from HTTP range validation. */
interface SignedSourceProfile {
  readonly name: string;
  readonly versionParam?: "version_id";
  readonly auth: readonly string[];
  readonly check: (
    headers: Headers,
    version: string | undefined,
    method: SignedReadRequestType["method"],
  ) => string | undefined;
}

/** Finalize and sign the exact wire inputs before dispatch, then validate provider metadata before exposing the body. */
export async function openSignedSource(
  input: string | URL,
  options: SignedSourceOptionsType,
  profile: SignedSourceProfile,
): Promise<ByteSource> {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.pathname === "/") {
    throw new TypeError(`${profile.name} requires an HTTPS object URL without embedded credentials or a fragment.`);
  }
  const selector = profile.versionParam ?? "versionId";
  const versions = url.searchParams.getAll(selector);
  if (
    [...url.searchParams.keys()].some((key) => key !== selector) ||
    versions.length > 1 || versions[0] === ""
  ) {
    throw new TypeError(`${profile.name} only accepts one optional ${selector} query value.`);
  }
  const { fetch, sign, signal, maxReadBytes, identity } = options;
  return await openHttpSource(url, {
    policy: { retries: 0 },
    ...(signal === undefined ? {} : { signal }),
    ...(maxReadBytes === undefined ? {} : { maxReadBytes }),
    ...(identity === undefined ? {} : { identity }),
    fetch: async (input, init) => {
      const method = init?.method;
      if (method !== "HEAD" && method !== "GET") throw new TypeError("Unsupported signed source request.");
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
        if (!profile.auth.includes(name)) {
          throw new TypeError(`The ${profile.name} signer may only return authentication headers.`);
        }
        headers.set(name, value);
      }
      signal?.throwIfAborted();
      const response = await fetch(input, { ...init, headers, credentials: "omit", redirect: "error" });
      if (response.redirected) {
        return await readResponse(response, () => {
          throw new TypeError("Signed object request followed a redirect.");
        });
      }
      if (response.ok) {
        const problem = profile.check(response.headers, versions[0], method);
        if (problem !== undefined) {
          return await readResponse(response, () => {
            throw new TypeError(problem);
          });
        }
      }
      return response;
    },
  });
}
