/** Read one explicitly addressed object through the native Alibaba Cloud OSS API. @module */
import { openHttpSource } from "./http.ts";
import { readResponse } from "./response.ts";
import type { FetchType } from "./request.ts";
import type { ByteSourceType, SourceReadOptionsType } from "./source.ts";

export type { FetchType } from "./request.ts";
export type { ByteSourceType, SourceReadOptionsType } from "./source.ts";

/** Give the signer the exact URL and headers that the client will send. */
export interface OssReadRequestType {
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
export interface OssSourceOptionsType extends SourceReadOptionsType {
  /** Transport that honors the supplied signal and redirect policy. */
  readonly fetch: FetchType;
  /** Authenticate the finalized request using caller-owned credentials. */
  readonly sign: (request: OssReadRequestType) => HeadersInit | Promise<HeadersInit>;
  /** Restrict decoded bytes per exact range read. */
  readonly maxReadBytes?: number;
  /** Caller-supplied replay namespace, without credentials. */
  readonly identity?: string;
}

/**
 * Open a native virtual-hosted OSS object over HTTPS.
 *
 * The caller supplies the exact object URL, optionally with a native versionId selector.
 * HEAD obtains its extent and strong ETag. Each later GET carries If-Match and an exact
 * range. The signer runs after those fields are set. No redirects or automatic retries
 * occur in this profile. Both responses must identify a regular object. Browser CORS must expose
 * the object type and version headers alongside the HTTP range headers.
 */
export async function openOssSource(input: string | URL, options: OssSourceOptionsType): Promise<ByteSourceType> {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.pathname === "/") {
    throw new TypeError("OSS requires an HTTPS object URL without embedded credentials or a fragment.");
  }
  const versions = url.searchParams.getAll("versionId");
  if (
    [...url.searchParams.keys()].some((key) => key !== "versionId") ||
    versions.length > 1 || versions[0] === ""
  ) {
    throw new TypeError("OSS only accepts one optional versionId query value.");
  }
  const { fetch, sign, signal, maxReadBytes, identity } = options;
  return await openHttpSource(url, {
    policy: { retries: 0 },
    ...(signal === undefined ? {} : { signal }),
    ...(maxReadBytes === undefined ? {} : { maxReadBytes }),
    ...(identity === undefined ? {} : { identity }),
    fetch: async (input, init) => {
      const method = init?.method;
      if (method !== "HEAD" && method !== "GET") throw new TypeError("Unsupported OSS source request.");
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
          name !== "authorization" && name !== "date" && name !== "x-oss-date" && name !== "x-oss-security-token" &&
          name !== "x-oss-content-sha256"
        ) {
          throw new TypeError("The OSS signer may only return authentication headers.");
        }
        headers.set(name, value);
      }
      signal?.throwIfAborted();
      const response = await fetch(input, { ...init, headers, credentials: "omit", redirect: "error" });
      if (response.redirected) {
        return await readResponse(response, () => {
          throw new TypeError("OSS object request followed a redirect.");
        });
      }
      if (response.ok) {
        const type = response.headers.get("x-oss-object-type");
        if (
          (type !== "Normal" && type !== "Appendable" && type !== "Multipart") ||
          response.headers.get("content-type") === "application/x-directory"
        ) {
          return await readResponse(response, () => {
            throw new TypeError("OSS response did not identify a regular object.");
          });
        }
        // The provider's HEAD examples use versionId without the second hyphen.
        const version = response.headers.get("x-oss-version-id");
        const alternate = response.headers.get("x-oss-versionid");
        if (
          versions[0] !== undefined && (
            (version ?? alternate) !== versions[0] || (alternate !== null && alternate !== versions[0])
          )
        ) {
          return await readResponse(response, () => {
            throw new TypeError("OSS response did not confirm the requested object version.");
          });
        }
      }
      return response;
    },
  });
}
