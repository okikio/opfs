/** Stable source capture, ledger sets and checked extent reads that ArFS open and file reads share. @module */
import { assertAtMost, assertInteger, createFormatLedger } from "../../format/budget.ts";
import { isBytes, toView } from "../../bytes.ts";
import { assertExtent } from "../../source.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ArfsReadType } from "./types.ts";
import { utf8 } from "./check.ts";

/** Snapshot the foreign descriptor once. The identifier's existence does not upgrade its evidence. */
export interface StableSourceType extends ByteSource {
  readonly identity: string;
  readonly stability: "immutable" | "provider" | "caller";
}
/** Copies the size, identity and reader of a source, and fails when the source is not stable. */
export function capture(source: ByteSource): StableSourceType {
  const { size, identity, stability, read } = source;
  assertInteger(size, "ArFS source size");
  if (
    typeof identity !== "string" || !identity.length ||
    (stability !== "immutable" && stability !== "provider" && stability !== "caller")
  ) throw unsupported("ArFS requires explicit stable source identity and evidence.");
  utf8(identity, 65536, "ArFS source identity");
  if (typeof read !== "function") throw new TypeError("ArFS source must provide read.");
  return Object.freeze({ size, identity, stability, read: read.bind(source) });
}
/** Preserve every parent ledger exactly once; counts reserve before library-owned output allocation. */
export function authority(options: FormatLimitsType, parents: readonly FormatLedger[] = []): FormatLedger[] {
  return [...new Set([...parents, createFormatLedger(options), ...(options.ledger ? [options.ledger] : [])])];
}
/** Combines optional signals into one that aborts when any of them aborts. */
export function combined(signals: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const values = [...new Set(signals.filter((s): s is AbortSignal => s !== undefined))];
  return values.length === 0 ? undefined : values.length === 1 ? values[0] : AbortSignal.any(values);
}
/** Exact chunked collection has finite caller-visible counts. Foreign source work and allocation remain opaque. */
export async function collect(
  source: ByteSource,
  offset: number,
  length: number,
  ledgers: readonly FormatLedger[],
  signal: AbortSignal | undefined,
  metadata: boolean,
): Promise<ArfsReadType> {
  signal?.throwIfAborted();
  assertExtent(source.size, offset, length);
  assertAtMost(length, metadata ? 4 * 1024 * 1024 : 16 * 1024 * 1024, "ArFS collected extent");
  const work = {
    sourceBytes: length,
    requests: Math.ceil(length / 65536),
    decodedBytes: metadata ? length : 0,
    outputBytes: metadata ? 0 : length,
  };
  for (const [kind, count] of Object.entries(work)) {
    for (const ledger of ledgers) ledger.reserve(kind as keyof FormatWorkType, count);
  }
  const bytes = new Uint8Array(length);
  for (let at = 0; at < length;) {
    signal?.throwIfAborted();
    const count = Math.min(65536, length - at);
    const value = await source.read(offset + at, count, signal ? { signal } : {});
    signal?.throwIfAborted();
    if (!isBytes(value)) throw invalid("ArFS source returned a non-byte extent.");
    const view = toView(value);
    if (view.byteLength !== count) throw invalid("ArFS source returned a different extent.");
    bytes.set(view, at);
    at += count;
  }
  signal?.throwIfAborted();
  return { bytes, integrity: "caller-supplied-data", scope: "selected-file-range", work };
}
