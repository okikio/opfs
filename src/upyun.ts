/** Native UPYUN file metadata and whole-file downloads. @module */
import { HttpError } from "./backend/http/client.ts";
import type { FetchType } from "./client/request.ts";
import { readResponse } from "./client/response.ts";
import type { SignedReadRequestType } from "./signed-source.ts";

export type { FetchType } from "./client/request.ts";
export type { SignedReadRequestType as UpyunReadRequestType } from "./signed-source.ts";

/** Properties returned by a native HEAD request. */
export interface UpyunMetadataType {
  /** A native file or folder. */
  readonly kind: "file" | "folder";
  /** The service's declared size in bytes. */
  readonly size: number;
  /** The service's creation timestamp in whole Unix seconds. */
  readonly created: number;
  /** The reported checksum, if supplied. HEAD does not verify the file. */
  readonly md5?: string;
}

/** The consumer owns the transport, signer, and credentials. */
export interface UpyunOptionsType {
  /** Transport must honor credential and redirect options. */
  readonly fetch: FetchType;
  /** Return authentication headers for the exact request. */
  readonly sign: (request: SignedReadRequestType) => HeadersInit | Promise<HeadersInit>;
}

/** Read access to one exact native UPYUN path. */
export interface UpyunFileType {
  /** Inspect the path without opening a download. */
  head(signal?: AbortSignal): Promise<UpyunMetadataType>;
  /** Open a whole-file stream. The caller must consume or cancel the returned stream. */
  download(signal?: AbortSignal): Promise<ReadableStream<Uint8Array>>;
}

/** Parse one decimal metadata field without rounding or accepting partial strings. */
function field(headers: Headers, name: string): number {
  const value = headers.get(name);
  if (value === null || !/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new TypeError(`Invalid UPYUN metadata field ${name}.`);
  }
  return Number(value);
}

/**
 * Bind a UPYUN REST URL such as `https://v0.api.upyun.com/bucket/path/file`.
 *
 * GET returns the complete current file and can observe changes since HEAD.
 * Pass a file path to download. HEAD also supports folder metadata. Browser
 * applications need permission to send authorization and read the metadata
 * headers. The caller owns any signing service and cancellation.
 */
export function openUpyunFile(input: string | URL, options: UpyunOptionsType): UpyunFileType {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search || url.pathname === "/") {
    throw new TypeError("UPYUN requires an HTTPS storage path without query parameters or embedded credentials.");
  }
  const { fetch, sign } = options;
  async function request(method: "HEAD" | "GET", signal?: AbortSignal): Promise<Response> {
    signal?.throwIfAborted();
    const headers = new Headers(
      await sign({
        method,
        url: url.href,
        headers: new Headers(),
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    headers.forEach((_value, name) => {
      if (name !== "authorization" && name !== "date" && name !== "content-md5") {
        throw new TypeError("UPYUN signer may only return authentication headers.");
      }
    });
    signal?.throwIfAborted();
    const response = await fetch(new URL(url), {
      method,
      headers,
      credentials: "omit",
      redirect: "error",
      ...(signal === undefined ? {} : { signal }),
    });
    if (response.status !== 200 || response.redirected || signal?.aborted) {
      return await readResponse(response, () => {
        signal?.throwIfAborted();
        if (response.redirected) throw new TypeError("UPYUN request followed a redirect.");
        throw new HttpError(response.status, `UPYUN ${method}`);
      });
    }
    return response;
  }
  return {
    async head(signal) {
      const response = await request("HEAD", signal);
      return await readResponse(response, () => {
        const kind = response.headers.get("x-upyun-file-type");
        if (kind !== "file" && kind !== "folder") throw new TypeError("UPYUN did not identify a file or folder.");
        const md5 = response.headers.get("content-md5");
        return {
          kind,
          size: field(response.headers, "x-upyun-file-size"),
          created: field(response.headers, "x-upyun-file-date"),
          ...(md5 === null ? {} : { md5 }),
        };
      });
    },
    async download(signal) {
      if (url.pathname.endsWith("/")) throw new TypeError("UPYUN download requires a file path.");
      const response = await request("GET", signal);
      if (response.body === null || response.headers.get("x-upyun-file-type") === "folder") {
        return await readResponse(response, () => {
          throw new TypeError("UPYUN did not return a file body.");
        });
      }
      return response.body;
    },
  };
}
