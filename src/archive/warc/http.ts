/**
 * HTTP request and response records for WARC files.
 *
 * A WARC `response` or `request` record holds the HTTP message as it went over
 * the wire: the start line, the header lines, an empty line, then the body.
 * {@link createResponseRecord} and {@link createRequestRecord} build that block and the record
 * around it. {@link parseHead} reads the start line and `Content-Type` back,
 * and finds where the body starts, so the writer can compute
 * `WARC-Payload-Digest` and report the status and media type for a CDXJ index.
 *
 * @module
 */
import { Sha256 } from "../../hash.ts";
import { base32 } from "./header.ts";
import type { WarcWriteRecordType, WarcWrittenType } from "./write.ts";

/**
 * One HTTP response for {@link createResponseRecord}. The record's block is the status line, the headers and the
 * body, as received, so give the headers and body you got, not decoded ones.
 */
export interface HttpResponseInputType {
  /** The URL that was fetched. It becomes `WARC-Target-URI`. */
  readonly url: string;
  /** HTTP status code, from 100 to 599. */
  readonly status: number;
  /** Reason phrase. Defaults to `OK` for 200 and an empty phrase otherwise. */
  readonly statusText?: string;
  /** Response headers, in the order received. */
  readonly headers?: HeadersInit;
  /** Response body as received. */
  readonly body?: Uint8Array;
  /** Capture time. Defaults to the time the record is written. */
  readonly date?: Date | string;
  /** HTTP version on the status line. Defaults to `HTTP/1.1`. */
  readonly version?: string;
}

/**
 * One HTTP request for {@link createRequestRecord}. Write it next to its response record, so a replay tool can see
 * what was asked.
 */
export interface HttpRequestInputType {
  /** The URL that was requested. It becomes `WARC-Target-URI`. */
  readonly url: string;
  /** HTTP method. Defaults to `GET`. */
  readonly method?: string;
  /** Request headers, in the order sent. */
  readonly headers?: HeadersInit;
  /** Request body. */
  readonly body?: Uint8Array;
  /** Capture time. Defaults to the time the record is written. */
  readonly date?: Date | string;
  /** HTTP version on the request line. Defaults to `HTTP/1.1`. */
  readonly version?: string;
}

/** The start of an HTTP message, read from a WARC block. */
export interface HttpHeadType {
  /** Status code, for a response. */
  readonly status?: number;
  /** Media type from `Content-Type`, lowercased and without parameters. */
  readonly mime?: string;
  /** Byte offset where the body starts, after the empty line. */
  readonly bodyOffset: number;
}

/** One UTF-8 encoder for the whole module. */
const encoder = new TextEncoder();
/** One UTF-8 decoder for the whole module. */
const decoder = new TextDecoder();

/** Refuses CR, LF and NUL, which would split or end a header line. */
function assertLine(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) throw new TypeError(`${label} contains a line break or NUL.`);
}

/** Joins a start line, header lines and the body into one HTTP message. */
function getMessage(start: string, headers: HeadersInit | undefined, body: Uint8Array | undefined): Uint8Array {
  // Keep the caller's order and casing: a WARC records what was on the wire.
  const pairs: [string, string][] = headers instanceof Headers
    ? [...headers]
    : Array.isArray(headers)
    ? headers.map(([name, value]) => [name, value])
    : Object.entries(headers ?? {});
  const lines = [start];
  for (const [name, value] of pairs) {
    assertLine(name, "HTTP header name");
    assertLine(value, "HTTP header value");
    lines.push(`${name}: ${value}`);
  }
  const head = encoder.encode(`${lines.join("\r\n")}\r\n\r\n`);
  const bytes = new Uint8Array(head.length + (body?.length ?? 0));
  bytes.set(head);
  if (body !== undefined) bytes.set(body, head.length);
  return bytes;
}

/**
 * Builds a WARC `response` record from a fetched HTTP response.
 *
 * The writer adds `WARC-Payload-Digest` over `body`, and reports `status` and
 * `mime` to `onRecord`, so a CDXJ line can be built from the report alone.
 *
 * @example
 * ```ts
 * import { createResponseRecord, createWarcStream } from "@okikio/opfs/archive/warc/write";
 *
 * const body = new TextEncoder().encode("<!doctype html><title>Hi</title>");
 * const stream = createWarcStream([
 *   createResponseRecord({ url: "https://example.com/", status: 200, headers: { "content-type": "text/html" }, body }),
 * ], { compression: "gzip" });
 * ```
 */
export function createResponseRecord(input: HttpResponseInputType): WarcWriteRecordType {
  if (!Number.isInteger(input.status) || input.status < 100 || input.status > 599) {
    throw new RangeError("HTTP status must be an integer from 100 to 599.");
  }
  const reason = input.statusText ?? (input.status === 200 ? "OK" : "");
  const version = input.version ?? "HTTP/1.1";
  assertLine(reason, "HTTP reason phrase");
  assertLine(version, "HTTP version");
  return {
    type: "response",
    targetUri: input.url,
    ...(input.date === undefined ? {} : { date: input.date }),
    contentType: "application/http; msgtype=response",
    // HTTP/1.1 keeps the space after the code even when the reason phrase is empty.
    block: getMessage(`${version} ${input.status} ${reason}`, input.headers, input.body),
  };
}

/**
 * Returns the `WARC-Payload-Digest` the writer computes for an HTTP body:
 * `sha256:` and unpadded Base32 of the SHA-256.
 *
 * Use it to decide, before writing, whether a body repeats an earlier one.
 */
export function getPayloadDigest(body: Uint8Array): string {
  const hash = new Sha256();
  hash.update(body);
  return `sha256:${base32(hash.digest())}`;
}

/** The WARC 1.1 profile URI for a revisit whose body matched an earlier capture's payload digest. */
export const IDENTICAL_PAYLOAD_PROFILE = "http://netpreserve.org/warc/1.1/revisit/identical-payload-digest";

/** Input for {@link createRevisitRecord}: the new response's head, and the record it repeats. */
export interface HttpRevisitInputType extends Omit<HttpResponseInputType, "body"> {
  /**
   * The earlier record whose body this capture repeats, as `onRecord`
   * reported it. Its `payloadDigest` becomes this record's
   * `WARC-Payload-Digest`, so both share one CDXJ `digest`.
   */
  readonly original: Pick<WarcWrittenType, "recordId" | "targetUri" | "date" | "payloadDigest">;
}

/**
 * Builds a WARC `revisit` record for a response whose body is identical to an
 * earlier capture's.
 *
 * Crawls fetch the same bytes again and again: a logo on every page, the same
 * script under several URLs, a page that did not change since the last crawl.
 * A revisit record keeps the new status line and headers and leaves out the
 * body, pointing at the record that holds it. The record uses the WARC 1.1
 * `identical-payload-digest` profile with `WARC-Refers-To`,
 * `WARC-Refers-To-Target-URI`, `WARC-Refers-To-Date` and
 * `WARC-Truncated: length`, as the specification asks. Replay tools such as
 * pywb and ReplayWeb.page serve the original body for it.
 *
 * Decide a duplicate by payload digest, which `onRecord` reports for every
 * response the writer computed one for.
 *
 * @example Write repeated bodies once.
 * ```ts
 * import { createResponseRecord, createRevisitRecord, createWarcStream } from "@okikio/opfs/archive/warc/write";
 * import type { WarcWrittenType } from "@okikio/opfs/archive/warc/write";
 *
 * const seen = new Map<string, WarcWrittenType>();
 * async function* records() {
 *   for await (const capture of captures) {
 *     const digest = getPayloadDigest(capture.body ?? new Uint8Array());
 *     const original = seen.get(digest);
 *     yield original === undefined
 *       ? createResponseRecord(capture)
 *       : createRevisitRecord({ ...capture, original });
 *   }
 * }
 * const warc = createWarcStream(records(), {
 *   compression: "gzip",
 *   onRecord: (written) => {
 *     if (written.type === "response" && written.payloadDigest) seen.set(written.payloadDigest, written);
 *   },
 * });
 * ```
 *
 * The writer reports `status` and `mime` for the revisit from its head, and its
 * `payloadDigest` is the original's, so a CDXJ line built from `onRecord` is
 * complete.
 */
export function createRevisitRecord(input: HttpRevisitInputType): WarcWriteRecordType {
  const { original } = input;
  if (original.payloadDigest === undefined) {
    throw new TypeError("A revisit needs the original record's payload digest.");
  }
  const response = createResponseRecord({ ...input, body: new Uint8Array() });
  return {
    ...response,
    type: "revisit",
    payloadDigest: original.payloadDigest,
    fields: [
      { name: "WARC-Profile", value: IDENTICAL_PAYLOAD_PROFILE },
      { name: "WARC-Refers-To", value: original.recordId },
      ...(original.targetUri === undefined ? [] : [{ name: "WARC-Refers-To-Target-URI", value: original.targetUri }]),
      { name: "WARC-Refers-To-Date", value: original.date },
      { name: "WARC-Truncated", value: "length" },
    ],
  };
}

/**
 * Builds a WARC `request` record from the HTTP request that was sent.
 *
 * The request line uses the URL's path and query, as HTTP/1.1 sends it.
 */
export function createRequestRecord(input: HttpRequestInputType): WarcWriteRecordType {
  const url = new URL(input.url);
  const method = input.method ?? "GET";
  const version = input.version ?? "HTTP/1.1";
  if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(method)) throw new TypeError("HTTP method must be a token.");
  assertLine(version, "HTTP version");
  return {
    type: "request",
    targetUri: input.url,
    ...(input.date === undefined ? {} : { date: input.date }),
    contentType: "application/http; msgtype=request",
    block: getMessage(`${method} ${url.pathname || "/"}${url.search} ${version}`, input.headers, input.body),
  };
}

/**
 * Reads the start line and `Content-Type` of an HTTP message, and where its body starts.
 *
 * Returns `undefined` when `bytes` has no complete header block within
 * `maxBytes`. Only the head is decoded; the body is never copied.
 */
export function parseHead(bytes: Uint8Array, maxBytes = 64 * 1024): HttpHeadType | undefined {
  const limit = Math.min(bytes.length, maxBytes);
  let end = -1;
  for (let at = 0; at + 3 < limit; at++) {
    if (bytes[at] === 13 && bytes[at + 1] === 10 && bytes[at + 2] === 13 && bytes[at + 3] === 10) {
      end = at;
      break;
    }
  }
  if (end < 0) return undefined;
  const lines = decoder.decode(bytes.subarray(0, end)).split("\r\n");
  const status = /^HTTP\/\d(?:\.\d)? (\d{3})(?: |$)/.exec(lines[0] ?? "");
  let mime: string | undefined;
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0 && line.slice(0, colon).trim().toLowerCase() === "content-type") {
      mime = line.slice(colon + 1).split(";")[0]!.trim().toLowerCase() || undefined;
    }
  }
  return {
    ...(status === null ? {} : { status: Number(status[1]) }),
    ...(mime === undefined ? {} : { mime }),
    bodyOffset: end + 4,
  };
}
