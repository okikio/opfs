/** Bounded BAI and CSI interval selection over a caller-asserted BAM/index pair. @module */
import { assertInteger } from "../format/budget.ts";
import { createView } from "../format/field.ts";
import { invalid, unsupported } from "../format/error.ts";
import { assertEndMarker, Budget, Cursor } from "./bam/bgzf.ts";
import { openHeader } from "./bam/header.ts";
import { parseRecord } from "./bam/record.ts";
import type { BamHeaderType, BamOptionsType, BamRecordType, BamWorkType, ByteSource } from "./bam/mod.ts";

export type { BamHeaderType, BamOptionsType, BamRecordType, BamWorkType, ByteSource };
export type { BamAuxiliaryType, BamLimitsType, BamReferenceType, SourceReadOptionsType } from "./bam/mod.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../format/budget.ts";

/** The caller obtained the index for this stable BAM and trusts its chunk boundaries. */
export interface IndexedBamOptionsType extends BamOptionsType {
  /** Confirms that the caller obtained this index for the exact, stable BAM source. */
  readonly pairing: "caller-asserted";
}

/** Select alignments overlapping the zero-based interval [start, end). */
export interface BamRegionType {
  /** Zero-based reference ordinal from the BAM header. */
  readonly referenceId: number;
  /** First zero-based reference position included in the query. */
  readonly start: number;
  /** Exclusive reference position at the end of the query. */
  readonly end: number;
  /** Cancels this query without closing either borrowed source. */
  readonly signal?: AbortSignal;
}

/** An open BAM and index pair that can serve interval reads. Both sources remain borrowed. */
export interface IndexedBamType {
  /** Reference names and metadata admitted from the BAM header. */
  readonly header: BamHeaderType;
  /** The index framing detected during open. */
  readonly format: "bai" | "csi";
  /** Checked blocks and complete records, with coverage dependent on the supplied index. */
  readonly completeness: "index-dependent";
  /** Streams alignments overlapping the interval, with bounded reads of the indexed BGZF blocks. */
  query(region: BamRegionType): AsyncGenerator<BamRecordType>;
  /** Read the accumulated work counters for the BAM and index sources. */
  inspect(): { readonly bam: BamWorkType; readonly index: BamWorkType };
}

interface ChunkType {
  start: bigint;
  end: bigint;
}
interface BinType {
  readonly lower: number;
  readonly upper: number;
  readonly chunks: readonly ChunkType[];
}

async function indexBytes(source: ByteSource, options: BamOptionsType) {
  if (source.stability !== "immutable" && source.stability !== "provider" && source.stability !== "caller") {
    throw new TypeError("The BAM index must be a stable byte source.");
  }
  const budget = new Budget(source, options);
  if (source.size < 4 || source.size > 8 * 1048576) budget.refuse("index source extent");
  const prefix = await budget.read(0, 4, options.signal);
  if (prefix[0] !== 31 || prefix[1] !== 139) {
    return { bytes: await budget.read(0, source.size, options.signal), budget, compressed: false };
  }
  await assertEndMarker(budget, options.signal);
  const cursor = new Cursor(budget, options.signal), blocks: Uint8Array[] = [];
  let extent = 0;
  for (let block = await cursor.member(); block !== null; block = await cursor.member()) {
    extent += block.length;
    if (extent > 16 * 1048576) budget.refuse("decoded index extent");
    blocks.push(block);
  }
  const bytes = new Uint8Array(extent);
  let offset = 0;
  for (const block of blocks) {
    bytes.set(block, offset);
    offset += block.length;
  }
  return { bytes, budget, compressed: true };
}

/** Parse only the two native-qualified CSI geometries and the fixed BAI hierarchy. */
function parse(bytes: Uint8Array, compressed: boolean, references: number, bamSize: number) {
  const magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (magic !== (compressed ? "CSI\x01" : "BAI\x01")) throw invalid("Invalid BAM index envelope.");
  const data = createView(bytes);
  let offset = 4;
  const read = (width: 4 | 8): number => {
    if (width > bytes.length - offset) throw invalid("Truncated BAM index field.");
    const start = offset;
    offset += width;
    return start;
  };
  const u32 = (): number => data.getUint32(read(4), true);
  const u64 = (): bigint => data.getBigUint64(read(8), true);
  const position = (value: bigint): bigint => {
    if (value > BigInt(bamSize) << 16n) throw invalid("BAM index offset exceeds its paired source.");
    return value;
  };
  const shift = compressed ? u32() : 14, depth = compressed ? u32() : 5;
  if (compressed && (shift !== 14 || (depth !== 3 && depth !== 6) || u32() !== 0)) {
    throw unsupported("CSI geometry is outside the qualified BAM profile.");
  }
  if (u32() !== references) throw invalid("BAM index reference count differs from its paired header.");
  const domain = 2 ** (shift + 3 * depth);
  const bins = Array.from({ length: depth + 2 }, (_, level) => (8 ** level - 1) / 7);
  const metadataBin = bins[depth + 1]! + 1;
  const tables: BinType[][] = [];
  let totalBins = 0, totalChunks = 0, totalLinear = 0;
  for (let ref = 0; ref < references; ref++) {
    const count = u32();
    totalBins += count;
    if (totalBins > 65536) throw invalid("BAM index bin ceiling exceeded.");
    const seen = new Set<number>(), table: BinType[] = [];
    for (let bin = 0; bin < count; bin++) {
      const id = u32();
      if (seen.has(id)) throw invalid("Duplicate BAM index bin.");
      seen.add(id);
      if (compressed) position(u64());
      const chunks = u32();
      totalChunks += chunks;
      if (totalChunks > 262144) throw invalid("BAM index chunk ceiling exceeded.");
      if (id === metadataBin) {
        if (chunks !== 2) throw invalid("Invalid BAM index metadata bin.");
        position(u64());
        position(u64());
        u64();
        u64();
        continue;
      }
      if (id >= bins[depth + 1]!) throw invalid("BAM index bin is outside its hierarchy.");
      let level = depth;
      while (id < bins[level]!) level--;
      const width = 2 ** (shift + 3 * (depth - level));
      const lower = (id - bins[level]!) * width;
      const ranges: ChunkType[] = [];
      for (let i = 0; i < chunks; i++) {
        const start = position(u64()), end = position(u64());
        if (start >= end) throw invalid("Invalid BAM index chunk extent.");
        ranges.push({ start, end });
      }
      table.push({ lower, upper: lower + width, chunks: ranges });
    }
    if (!compressed) {
      const count = u32();
      totalLinear += count;
      if (totalLinear > 262144) throw invalid("BAI linear table ceiling exceeded.");
      for (let i = 0; i < count; i++) position(u64());
    }
    tables.push(table);
  }
  if (bytes.length - offset === 8) u64();
  if (offset !== bytes.length) throw invalid("Unexpected bytes after the BAM index.");
  return { domain, tables };
}

function select(bins: readonly BinType[], start: number, end: number): ChunkType[] {
  const selected: ChunkType[] = [];
  for (const bin of bins) {
    if (bin.upper <= start || bin.lower >= end) continue;
    for (const { start, end } of bin.chunks) {
      if (selected.length === 4096) throw invalid("Selected BAM index chunk ceiling exceeded.");
      selected.push({ start, end });
    }
  }
  selected.sort((a, b) => a.start < b.start ? -1 : a.start > b.start ? 1 : 0);
  const ranges: ChunkType[] = [];
  for (const chunk of selected) {
    const last = ranges.at(-1);
    if (!last || chunk.start > last.end) ranges.push(chunk);
    else if (chunk.end > last.end) last.end = chunk.end;
  }
  return ranges;
}

/** Borrow a stable BAM and its index. Queries share the dataset's finite read budget. */
export async function openIndexedBam(
  source: ByteSource,
  index: ByteSource,
  options: IndexedBamOptionsType,
): Promise<IndexedBamType> {
  if (options.pairing !== "caller-asserted") throw new TypeError("Supply an explicit BAM/index pairing assertion.");
  const policy = { ...options };
  const { header, budget, cursor: records } = await openHeader(source, policy);
  const { bytes, budget: indexBudget, compressed } = await indexBytes(index, policy);
  const { domain, tables } = parse(bytes, compressed, header.references.length, source.size);
  const first = await records.location();
  let active = false;
  return {
    header,
    format: compressed ? "csi" : "bai",
    completeness: "index-dependent",
    inspect: () => ({ bam: budget.inspect(), index: indexBudget.inspect() }),
    async *query({ referenceId, start, end, signal }) {
      assertInteger(referenceId, "Reference ordinal");
      assertInteger(start, "Region start");
      assertInteger(end, "Region end");
      const reference = header.references[referenceId];
      if (!reference || start >= end || end > Math.min(reference.length, domain)) {
        throw new RangeError("BAM region is outside its indexed reference.");
      }
      signal?.throwIfAborted();
      if (active) throw new TypeError("Only one indexed BAM query may be active.");
      active = true;
      try {
        let ordinal = 0, last = -1n;
        const cursor = new Cursor(budget, signal);
        for (const chunk of select(tables[referenceId]!, start, end)) {
          if (first === null || chunk.start < first) {
            throw invalid("BAM index chunk starts before the first alignment.");
          }
          await cursor.seek(chunk.start);
          for (
            let location = await cursor.location();
            location !== null && location < chunk.end;
            location = await cursor.location()
          ) {
            budget.record();
            const length = createView(await cursor.take(4)).getInt32(0, true);
            if (length < 32) throw invalid("Invalid indexed BAM record extent.");
            if (length > budget.limits.maxRecordBytes) budget.refuse("indexed record");
            budget.reserve("outputBytes", length * 16 + 256);
            const bytes = await cursor.take(length);
            if (location <= last) continue;
            last = location;
            const value = parseRecord(
              bytes,
              header.references,
              ordinal++,
              location,
              budget.limits.maxCigar,
              budget.limits.maxAuxiliary,
            );
            if (value.referenceId !== referenceId || value.position < 0 || value.position >= end) continue;
            let span = 0;
            if ((value.flags & 4) === 0) {
              for (const part of value.cigar) if ("MDN=X".includes(part.operation)) span += part.length;
            }
            if (value.position + Math.max(1, span) > start) yield value;
          }
        }
      } finally {
        active = false;
      }
    },
  };
}
