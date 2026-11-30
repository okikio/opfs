/**
 * Parse-time cursor and IFD field access for GeoTIFF.
 *
 * `openGeotiff` reads each image file directory (IFD) through these helpers. They charge every fetch and every
 * retained metadata byte to the open ledger, in the same order as the reads, so the work counters do not depend on
 * how the parse code is split.
 *
 * @module
 */
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import { collect, extent, product, reserve } from "./work.ts";
import type { AuthorityType, ImageType, SourceStateType, WorkType } from "./work.ts";

/** Byte width of each TIFF field type, indexed by the type code. Index 0 and unknown codes have no width. */
export const widths: readonly number[] = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

/** One IFD entry: its tag, type, count and value location. */
export interface FieldType {
  tag: number;
  type: number;
  count: number;
  offset: number;
  length: number;
}

/** A byte range `[offset, end)` in the source. */
export interface RangeType {
  offset: number;
  end: number;
}

/**
 * Reads source bytes and charges metadata during one `openGeotiff` call.
 *
 * Each fetch checks the extent, reserves the bytes and requests on the open authority, then reads.
 * `meta` charges retained metadata against the caller's `maxMetadataBytes` limit.
 */
export class Cursor {
  /** The source the open call reads. */
  readonly source: SourceStateType;
  /** The ledgers and signal of the open call. */
  readonly opening: AuthorityType;
  /** The work counters of the open call. */
  readonly opened: WorkType;
  /** The resolved metadata limit, in bytes. */
  readonly metadata: number;

  constructor(source: SourceStateType, opening: AuthorityType, opened: WorkType, metadata: number) {
    this.source = source;
    this.opening = opening;
    this.opened = opened;
    this.metadata = metadata;
  }

  /** Read `length` bytes at `offset` after the extent check and the ledger reservation. */
  async fetch(offset: number, length: number): Promise<Uint8Array> {
    extent(this.source, offset, length);
    reserve(this.opening, this.opened, length, Math.ceil(length / 65536));
    return await collect(this.source, offset, length, this.opening);
  }

  /** Charge `n` retained metadata bytes. Throws a budget error when the limit would pass. */
  meta(n: number): void {
    assertInteger(n, "GeoTIFF metadata");
    assertAtMost(n, this.metadata - this.opened.metadataBytes, "GeoTIFF retained metadata");
    this.opened.metadataBytes += n;
  }
}

/**
 * The fields of one IFD, with lazy, cached reads of their values.
 *
 * Values are read only when a tag is asked for, and each tag is read at most once.
 */
export class Fields {
  readonly #map: Map<number, FieldType>;
  readonly #cursor: Cursor;
  readonly #little: boolean;
  readonly #limit: number;
  readonly #cache = new Map<number, Uint8Array>();

  constructor(map: Map<number, FieldType>, cursor: Cursor, little: boolean, limit: number) {
    this.#map = map;
    this.#cursor = cursor;
    this.#little = little;
    this.#limit = limit;
  }

  /** Whether the IFD has `tag`. */
  has(tag: number): boolean {
    return this.#map.has(tag);
  }

  /** The entry for `tag`, if present. */
  get(tag: number): FieldType | undefined {
    return this.#map.get(tag);
  }

  /** Every tag in the IFD, in table order. */
  tags(): number[] {
    return [...this.#map.keys()];
  }

  /** The raw value bytes of `tag`, or `undefined` when the tag is absent. */
  async bytes(tag: number): Promise<Uint8Array | undefined> {
    const f = this.#map.get(tag);
    if (!f) return undefined;
    let b = this.#cache.get(tag);
    if (b) return b;
    assertAtMost(f.length, this.#limit, "GeoTIFF known-tag bytes");
    this.#cursor.meta(f.length);
    b = await this.#cursor.fetch(f.offset, f.length);
    this.#cache.set(tag, b);
    return b;
  }

  /** The numeric values of `tag`. Throws when the field type is not in `types`. */
  async numbers(tag: number, types: readonly number[]): Promise<number[] | undefined> {
    const f = this.#map.get(tag);
    if (!f) return undefined;
    if (!types.includes(f.type)) throw invalid(`Unexpected TIFF type for tag ${tag}.`);
    const b = (await this.bytes(tag))!, v = createView(b), out: number[] = [], little = this.#little;
    this.#cursor.meta(product(f.count, 8));
    for (let i = 0; i < f.count; i++) {
      const at = i * widths[f.type]!;
      out.push(
        f.type === 1
          ? v.getUint8(at)
          : f.type === 3
          ? v.getUint16(at, little)
          : f.type === 4
          ? v.getUint32(at, little)
          : v.getFloat64(at, little),
      );
    }
    return out;
  }

  /** One integer value of `tag`, or `fallback` when the tag is absent. Throws when both are missing. */
  async scalar(tag: number, fallback?: number): Promise<number> {
    const n = await this.numbers(tag, [1, 3, 4]);
    if (!n) {
      if (fallback !== undefined) return fallback;
      throw invalid(`Missing required TIFF tag ${tag}.`);
    }
    if (n.length !== 1) throw invalid(`TIFF tag ${tag} requires one value.`);
    return n[0]!;
  }
}

/**
 * Read the entry table of the IFD at `next`.
 *
 * Records the table and each out-of-line value extent in `protect`, so raster blocks cannot overlap them later.
 * Returns the fields and the offset of the next IFD (0 at the end of the chain).
 */
export async function readTable(
  cursor: Cursor,
  little: boolean,
  next: number,
  count: number,
  protect: RangeType[],
): Promise<{ map: Map<number, FieldType>; next: number }> {
  const table = await cursor.fetch(next + 2, product(count, 12) + 4), tv = createView(table);
  const map = new Map<number, FieldType>();
  let previous = -1;
  for (let i = 0; i < count; i++) {
    const at = i * 12,
      tag = tv.getUint16(at, little),
      type = tv.getUint16(at + 2, little),
      n = tv.getUint32(at + 4, little);
    if (tag <= previous) throw invalid("TIFF tags must be increasing and unique.");
    previous = tag;
    const width = widths[type];
    if (!width) throw unsupported("Unknown TIFF field type.");
    const length = product(n, width), offset = length <= 4 ? next + 2 + at + 8 : tv.getUint32(at + 8, little);
    extent(cursor.source, offset, length);
    if (length > 4 && (offset < 8 || offset % 2)) throw invalid("Unaligned TIFF field extent.");
    if (length > 4) protect.push({ offset, end: offset + length });
    map.set(tag, { tag, type, count: n, offset, length });
    cursor.opened.entries++;
  }
  return { map, next: tv.getUint32(count * 12, little) };
}

/**
 * Check that the blocks are exact, inside the source and do not overlap one another.
 *
 * Sorting a bounded copied index detects ambiguous reuse without changing the physical block order.
 */
export function checkBlocks(
  source: SourceStateType,
  offsets: readonly number[],
  lengths: readonly number[],
  expected: (i: number) => number,
): void {
  for (let i = 0; i < offsets.length; i++) {
    const n = expected(i);
    if (!offsets[i] || lengths[i] !== n) {
      throw unsupported("Sparse or non-exact uncompressed TIFF blocks are outside this profile.");
    }
    extent(source, offsets[i]!, n);
  }
  const order = Uint32Array.from({ length: offsets.length }, (_, i) => i);
  order.sort((a, b) => offsets[a]! - offsets[b]!);
  for (let i = 1; i < order.length; i++) {
    const previous = order[i - 1]!, current = order[i]!;
    if (offsets[current]! < offsets[previous]! + lengths[previous]!) {
      throw unsupported("Overlapping TIFF blocks are outside this profile.");
    }
  }
}

/**
 * Check that no raster block overlaps structural metadata.
 *
 * A conservative profile prevents raster bytes from doubling as admitted structural authority.
 * Sorts `protect` in place.
 */
export function checkStructure(images: readonly ImageType[], protect: RangeType[]): void {
  protect.sort((a, b) => a.offset - b.offset);
  const merged: RangeType[] = [];
  for (const range of protect) {
    const last = merged.at(-1);
    if (last && range.offset <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  for (const img of images) {
    for (let i = 0; i < img.public.blocks; i++) {
      const start = img.offsets[i]!, end = start + img.lengths[i]!;
      let lo = 0, hi = merged.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (merged[mid]!.end <= start) lo = mid + 1;
        else hi = mid;
      }
      if (lo < merged.length && merged[lo]!.offset < end) {
        throw unsupported("TIFF raster storage overlaps structural metadata in this conservative profile.");
      }
    }
  }
}
