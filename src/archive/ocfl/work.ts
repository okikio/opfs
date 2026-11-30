/** Checked whole-buffer reads of supplied OCFL files. @module */
import { assertAtMost, FormatBudget } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { assertExtent } from "../../source.ts";
import type { FormatWorkType } from "../../format/budget.ts";
import type { OcflSelectOptionsType } from "./types.ts";

/** Reserve whole-buffer and physical acquisition before allocation; internal reads do not double-charge the outer ledger. */
export async function bytesOf(
  source: ByteSource,
  offset: number,
  length: number,
  options: OcflSelectOptionsType,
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
  assertAtMost(length, work.limits.maxSourceBytes, "OCFL source bytes");
  assertAtMost(Math.ceil(length / chunk), work.limits.maxRequests, "OCFL requests");
  outer?.reserve("sourceBytes", length);
  outer?.reserve("requests", Math.ceil(length / chunk));
  if (decoded) work.decoded(length);
  else work.output(length);
  const bytes = new Uint8Array(length);
  for (let written = 0; written < length;) {
    const part = await work.read(offset + written, Math.min(chunk, length - written));
    bytes.set(part, written);
    written += part.length;
  }
  options.signal?.throwIfAborted();
  return { bytes, work: work.inspect() };
}
