/** Path checks and checked whole-buffer reads of supplied BagIt files. @module */
import { assertAtMost, FormatBudget } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { assertExtent } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Percent decoding is deliberately one pass and covers ONLY the three BagIt escapes. */
export function decodePath(value: string): string {
  return value.replace(/%([\s\S]{0,2})/g, (_match, digits: string) => {
    if (/^0a$/i.test(digits)) return "\n";
    if (/^0d$/i.test(digits)) return "\r";
    if (digits === "25") return "%";
    throw invalid("BagIt paths may percent-encode only CR, LF and percent.");
  });
}

/** No host-path interpretation, normalization, symlink expansion or alias fallback is permitted. */
export function admitPath(value: string, maximum: number): void {
  if (typeof value !== "string") throw invalid("BagIt paths must be literal Unicode strings.");
  // UTF8 takes at least one byte per UTF16 code unit for well-formed strings.
  assertAtMost(value.length, maximum, "BagIt path bytes");
  if (
    !value || !value.isWellFormed() || value.includes("\\") || value.includes("\0") || value.startsWith("/") ||
    /^[A-Za-z]:/.test(value) || value.startsWith("~")
  ) throw invalid("Unsafe BagIt relative path.");
  assertAtMost(new TextEncoder().encode(value).length, maximum, "BagIt path bytes");
  const parts = value.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." || /^[ \t]|[ \t]$/.test(part))) {
    throw unsupported("Empty, dot and ambiguous whitespace path components are outside this profile.");
  }
}

/** Exact buffered reads admit the full allocation and physical request count before starting. */
export async function bytesOf(
  source: ByteSource,
  offset: number,
  length: number,
  options: FormatLimitsType & { readonly signal?: AbortSignal },
  chunk: number,
  decoded: boolean,
): Promise<{ bytes: Uint8Array; work: FormatWorkType }> {
  assertExtent(source.size, offset, length);
  options.signal?.throwIfAborted();
  const outer = options.ledger;
  const work = new FormatBudget(source, {
    ...options,
    ...(outer
      ? {
        ledger: {
          reserve(kind, count) {
            if (kind !== "sourceBytes" && kind !== "requests") outer.reserve(kind, count);
          },
          inspect: () => outer.inspect(),
        },
      }
      : {}),
  }, options.signal);
  assertAtMost(length, work.limits.maxSourceBytes, "BagIt source bytes");
  assertAtMost(Math.ceil(length / chunk), work.limits.maxRequests, "BagIt requests");
  // Reserve the entire verifier/preview acquisition before allocating, including aggregate limits.
  outer?.reserve("sourceBytes", length);
  outer?.reserve("requests", Math.ceil(length / chunk));
  if (decoded) work.decoded(length);
  else work.output(length);
  options.signal?.throwIfAborted();
  const bytes = new Uint8Array(length);
  for (let written = 0; written < length;) {
    const part = await work.read(offset + written, Math.min(chunk, length - written));
    bytes.set(part, written);
    written += part.length;
  }
  options.signal?.throwIfAborted();
  return { bytes, work: work.inspect() };
}
