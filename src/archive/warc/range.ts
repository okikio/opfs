/** Read one record from a caller-supplied compressed WARC extent. @module */
import { collectBytes } from "../../stream/mod.ts";
import { assertExtent, createByteSource } from "../../source.ts";
import type { ByteSource } from "../../source.ts";
import { decompressDeflate } from "../../codec/inflate.ts";
import type { CompressionOptionsType } from "../../codec/native.ts";
import { FormatBudget } from "../../format/budget.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { openWarc } from "./mod.ts";
import type { WarcArchive } from "./mod.ts";

export type { ByteSource, SourceReadOptionsType } from "../../source.ts";
export type { CompressionOptionsType } from "../../codec/native.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
export type {
  WarcArchive,
  WarcEntryType,
  WarcFieldType,
  WarcReadOptionsType,
  WarcReadType,
  WarcVerificationType,
  WarcVerifyOptionsType,
} from "./mod.ts";

/** Exact gzip coordinates from a trusted CDXJ index or another index provider. */
export interface WarcGzipRangeType {
  /** Compressed offset within the WARC file. */
  readonly offset: number;
  /** Complete compressed record extent in bytes. */
  readonly length: number;
}

/**
 * Open one indexed gzip record without scanning preceding records.
 *
 * The supplied extent must contain one complete gzip record. The bounded decoded
 * record is retained to provide the existing WARC metadata and block operations.
 * Gzip checks finish before the record is exposed. Keep the source stable across
 * reads. The source remains borrowed.
 */
export async function openWarcGzipRecord(
  source: ByteSource,
  range: WarcGzipRangeType,
  options: CompressionOptionsType = {},
): Promise<WarcArchive> {
  const { offset, length } = range;
  const policy = { ...options };
  if (source.stability === undefined) throw unsupported("Indexed WARC gzip requires stable source evidence.");
  assertExtent(source.size, offset, length);
  if (length < 20) throw invalid("Truncated WARC gzip member.");
  const budget = new FormatBudget(source, policy, policy.signal);
  const { ledger, ...limits } = policy;
  // The input owner charges physical reads. The codec charges decoded and output
  // bytes before passing them to the collector.
  const codecPolicy: CompressionOptionsType = ledger === undefined ? limits : {
    ...limits,
    ledger: {
      reserve(kind: Parameters<typeof ledger.reserve>[0], count: number) {
        if (kind === "decodedBytes" || kind === "outputBytes") ledger.reserve(kind, count);
      },
      inspect: () => ledger.inspect(),
    },
  };
  const quantum = policy.maxChunkBytes ?? 65536;
  let remaining = length;
  const compressed = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (remaining === 0) {
        controller.close();
        return;
      }
      const size = Math.min(remaining, quantum);
      const bytes = await budget.read(offset + length - remaining, size);
      remaining -= size;
      controller.enqueue(bytes);
    },
  }, { highWaterMark: 0 });
  const record = await collectBytes(
    decompressDeflate(compressed, "gzip", codecPolicy),
    budget.limits.maxOutputBytes,
    policy.signal,
    "read",
    "WARC gzip record",
  );
  const archive = await openWarc(createByteSource(record), {
    ...(policy.signal === undefined ? {} : { signal: policy.signal }),
    maxEntries: 1,
  });
  if (archive.entries.length !== 1) throw invalid("WARC gzip extent must contain exactly one record.");
  return archive;
}
