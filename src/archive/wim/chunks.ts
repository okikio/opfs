/** Range decode of one XPRESS or LZX WIM resource. @module */
import { assertAtMost } from "../../format/budget.ts";
import { decodeXpress } from "../../codec/xpress.ts";
import { decodeLzx } from "../../codec/lzx.ts";
import { invalid } from "../../format/error.ts";
import type { WimResourceType } from "./types.ts";
import type { WimBudget } from "./budget.ts";
import { wide } from "./parse.ts";
import type { PolicyType } from "./parse.ts";

/** Decoded bytes of a range and the codec work spent on it. */
export interface DecodedType {
  readonly bytes: Uint8Array;
  readonly xpressSteps: number;
  readonly lzxSteps: number;
  readonly lzxBlocks: number;
}

/**
 * Decodes bytes `offset..offset+length` of a compressed resource.
 *
 * The resource is split into 32 KiB chunks with a chunk table in front. The whole table is checked first, so a bad
 * table fails before any payload is read. Then all chunks that cover the range are reserved in one step, before the
 * result buffer is allocated, and only those chunks are read and decoded.
 */
export async function decodeRange(
  item: WimResourceType,
  offset: number,
  length: number,
  work: WimBudget,
  signal: AbortSignal | undefined,
  policy: PolicyType,
): Promise<DecodedType> {
  if (!length) return { bytes: new Uint8Array(0), xpressSteps: 0, lzxSteps: 0, lzxBlocks: 0 };
  const chunks = Math.ceil(item.size / 32768), width = item.size < 4294967296 ? 4 : 8;
  assertAtMost(chunks, item.compression === "lzx" ? policy.lzxChunks : policy.chunks, "WIM resource chunks");
  const tableLength = (chunks - 1) * width;
  assertAtMost(tableLength, policy.chunkTable, "WIM chunk table bytes");
  if (tableLength >= item.storedSize) throw invalid("WIM chunk table exceeds its resource.");
  work.work.decoded(tableLength);
  const table = await work.collect(item.offset, tableLength), view = new DataView(table.buffer);
  const packedSize = item.storedSize - tableLength;
  const boundary = (index: number): number =>
    index === 0
      ? 0
      : index === chunks
      ? packedSize
      : width === 4
      ? view.getUint32((index - 1) * width, true)
      : wide(view, (index - 1) * width);
  const plan: { offset: number; packed: number; decoded: number; logical: number }[] = [];
  let start = 0, sourceBytes = 0, decodedBytes = 0;
  for (let index = 0; index < chunks; index++) {
    signal?.throwIfAborted();
    const end = boundary(index + 1), logical = index * 32768, decoded = Math.min(32768, item.size - logical);
    if (end <= start || end > packedSize || end - start > decoded) {
      throw invalid("WIM chunk offsets or lengths are invalid.");
    }
    if (logical < offset + length && logical + decoded > offset) {
      plan.push({ offset: item.offset + tableLength + start, packed: end - start, decoded, logical });
      sourceBytes += end - start;
      decodedBytes += decoded;
    }
    start = end;
  }
  work.work.decoded(decodedBytes);
  work.prepare(sourceBytes, plan.length);
  const bytes = new Uint8Array(length);
  let xpressSteps = 0, lzxSteps = 0, lzxBlocks = 0;
  for (const part of plan) {
    signal?.throwIfAborted();
    const packed = await work.collect(part.offset, part.packed);
    let decoded = packed;
    if (part.packed !== part.decoded) {
      decoded = new Uint8Array(part.decoded);
      if (item.compression === "lzx") {
        decodeLzx(packed, decoded, (count) => {
          signal?.throwIfAborted();
          assertAtMost(count, policy.lzxSteps - lzxSteps, "WIM LZX steps");
          lzxSteps += count;
        }, () => {
          signal?.throwIfAborted();
          assertAtMost(1, policy.lzxBlocks - lzxBlocks, "WIM LZX blocks");
          lzxBlocks++;
        });
      } else {
        decodeXpress(packed, decoded, (count) => {
          signal?.throwIfAborted();
          assertAtMost(count, policy.steps - xpressSteps, "WIM XPRESS steps");
          xpressSteps += count;
        });
      }
    }
    signal?.throwIfAborted();
    const from = Math.max(offset, part.logical), to = Math.min(offset + length, part.logical + part.decoded);
    bytes.set(decoded.subarray(from - part.logical, to - part.logical), from - offset);
  }
  return { bytes, xpressSteps, lzxSteps, lzxBlocks };
}
