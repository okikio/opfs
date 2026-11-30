/**
 * Digest checks for the WARC records a WACZ index points at.
 *
 * A WARC record can carry two digests. `WARC-Block-Digest` covers the whole
 * block: for an HTTP response, the status line, the headers and the body.
 * `WARC-Payload-Digest` covers only the HTTP body, so two captures of the same
 * body share it, and a CDXJ line's `digest` copies it. The ZIP's sha256 in
 * `datapackage.json` proves a WARC file did not change after packaging; these
 * digests prove each record matches what the crawler wrote, which also catches
 * a crawler that recorded the wrong bytes.
 *
 * Both checks need the whole block in memory, because Web Crypto has no
 * incremental digest. `maxVerifyBytes` bounds that; a larger record is counted
 * as not checked, not as a failure.
 *
 * @module
 */
import { ArchiveError } from "../../format/error.ts";
import { base32 } from "../warc/header.ts";
import { readHttpHead } from "../warc/http.ts";
import type { WarcArchiveType, WarcEntryType } from "../warc/mod.ts";

/** Options that turn on record digest checks in `verify()`. */
export interface DigestOptionsType {
  /** Web Crypto, usually `crypto.subtle`. Passing it opts in: the library never reaches for a global. */
  readonly subtle: Pick<SubtleCrypto, "digest">;
  /** Largest record block hashed. Default 1 MiB, the same default and 16 MiB ceiling as `WarcArchiveType.verifyBlock`. */
  readonly maxVerifyBytes?: number;
}

/** What one record's digest check found. */
export type DigestResultType = "matched" | "absent" | "skipped" | "failed";

/** Returns a WARC header field's value, matching the name without case. */
export function getField(entry: WarcEntryType, name: string): string | undefined {
  const lower = name.toLowerCase();
  return entry.fields.find((field) => field.name.toLowerCase() === lower)?.value;
}

/**
 * Normalizes a digest for comparison. CDXJ files write `sha256:`, `sha-256:`
 * or a bare value; WARC writes `sha256:` or `sha1:`, and base32 values may or
 * may not carry `=` padding (warcio pads, this library does not). The label,
 * case and padding are normalized; the encoding (base32 or hex) must match.
 */
export function getDigest(value: string): string {
  const colon = value.indexOf(":");
  const body = value.slice(colon + 1).replace(/=+$/, "").toLowerCase();
  return colon < 0 ? body : `${value.slice(0, colon).replace("-", "").toLowerCase()}:${body}`;
}

/** Splits `sha1:<base32>` or `sha256:<base32>` into a Web Crypto name and the value. Other forms return `undefined`. */
function getAlgorithm(value: string): { readonly name: "SHA-1" | "SHA-256"; readonly value: string } | undefined {
  const match = /^(sha-?1|sha-?256):([A-Za-z2-7]+)=*$/i.exec(value.trim());
  if (match === undefined || match === null) return undefined;
  const name = match[1]!.replace("-", "").toLowerCase() === "sha1" ? "SHA-1" : "SHA-256";
  const length = name === "SHA-1" ? 32 : 52;
  return match[2]!.length === length ? { name, value: match[2]!.toUpperCase() } : undefined;
}

/**
 * Checks `WARC-Block-Digest` through the WARC reader's own `verifyBlock`.
 *
 * Returns `absent` when the record has no block digest or uses an encoding
 * this check does not read (such as hex), and `skipped` when the block is
 * larger than `maxVerifyBytes`.
 */
export async function checkBlockDigest(
  warc: WarcArchiveType,
  entry: WarcEntryType,
  options: DigestOptionsType,
): Promise<DigestResultType> {
  if (!entry.readable) return "absent";
  const labelled = getField(entry, "WARC-Block-Digest");
  if (labelled === undefined || getAlgorithm(labelled) === undefined) return "absent";
  const maximum = options.maxVerifyBytes ?? 1024 * 1024;
  if (entry.size > maximum) return "skipped";
  try {
    await warc.verifyBlock(entry.id, { subtle: options.subtle, maxVerifyBytes: maximum });
    return "matched";
  } catch (cause) {
    if (cause instanceof ArchiveError && cause.code === "checksum-mismatch") return "failed";
    throw cause;
  }
}

/**
 * Checks `WARC-Payload-Digest` of an HTTP `response` record against its body.
 *
 * Returns `absent` for other record types, for a record with no payload
 * digest, and for a chunked response: WARC writers disagree on whether the
 * payload digest covers the chunked bytes or the decoded body, so neither
 * answer can be called wrong. `Content-Encoding` is not decoded, because
 * writers agree that the payload is the body as sent.
 */
export async function checkPayloadDigest(
  warc: WarcArchiveType,
  entry: WarcEntryType,
  options: DigestOptionsType,
): Promise<DigestResultType> {
  if (entry.type !== "response" || !entry.readable) return "absent";
  const labelled = getField(entry, "WARC-Payload-Digest");
  const algorithm = labelled === undefined ? undefined : getAlgorithm(labelled);
  if (algorithm === undefined) return "absent";
  const maximum = options.maxVerifyBytes ?? 1024 * 1024;
  if (entry.size > maximum) return "skipped";
  const block = (await warc.read(entry.id)).bytes;
  const head = readHttpHead(block);
  if (head === undefined) return "absent";
  const text = new TextDecoder().decode(block.subarray(0, head.bodyOffset));
  if (/\r?\ntransfer-encoding:[^\r\n]*chunked/i.test(text)) return "absent";
  const body = new Uint8Array(block.subarray(head.bodyOffset));
  const digest = new Uint8Array(await options.subtle.digest(algorithm.name, body.buffer));
  return base32(digest) === algorithm.value ? "matched" : "failed";
}
