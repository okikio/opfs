/** Bounded classic GeoTIFF metadata and uncompressed raw raster windows. @module */
import { resolveLimit } from "../../integer.ts";
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { Geotiff, GeotiffGeoType, GeotiffImageType, GeotiffKeyType, GeotiffOpenOptionsType } from "./types.ts";
import { Raster } from "./raster.ts";
import { authority, collect, extent, fresh, product, reserve, sampleOf } from "./work.ts";
import type { ImageType, SourceStateType } from "./work.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
/** One IFD entry: its tag, type, count and value location. */
interface FieldType {
  tag: number;
  type: number;
  count: number;
  offset: number;
  length: number;
}
/** Inspect only explicitly admitted classic, uncompressed geospatial raster storage. */
export async function openGeotiff(input: ByteSource, inputOptions: GeotiffOpenOptionsType): Promise<Geotiff> {
  const options = { ...inputOptions };
  if (options.profile !== "classic-geotiff-raw") throw new TypeError("Select classic-geotiff-raw explicitly.");
  const { size, identity, stability } = input, read = input.read.bind(input);
  assertInteger(size, "GeoTIFF source size");
  if (identity !== undefined && (typeof identity !== "string" || !identity.length || identity.length > 8192)) {
    throw new TypeError("GeoTIFF identity must contain 1–8192 UTF-16 code units.");
  }
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown GeoTIFF source stability.");
  }
  if (stability === undefined && options.allowUnverifiedSource !== true) {
    throw unsupported("GeoTIFF requires source stability evidence or explicit allowUnverifiedSource.");
  }
  const policy = {
    images: resolveLimit(options.maxImages, 64, 1024, "GeoTIFF images"),
    entries: resolveLimit(options.maxEntries, 1024, 8192, "GeoTIFF IFD entries"),
    chunks: resolveLimit(options.maxChunks, 65536, 1048576, "GeoTIFF chunks"),
    metadata: resolveLimit(options.maxMetadataBytes, 8 << 20, 64 << 20, "GeoTIFF metadata"),
    tag: resolveLimit(options.maxTagBytes, 1 << 20, 16 << 20, "GeoTIFF tag bytes"),
    keys: resolveLimit(options.maxKeys, 1024, 8192, "GeoTIFF keys"),
    pixels: resolveLimit(options.maxPixels, 1048576, 16777216, "GeoTIFF pixels"),
    output: resolveLimit(options.maxWindowBytes, 16 << 20, 64 << 20, "GeoTIFF window bytes"),
    spans: resolveLimit(options.maxSpans, 65536, 1048576, "GeoTIFF spans"),
  };
  const ifdExtents: { offset: number; end: number }[] = [];
  const opening = authority(options),
    opened = fresh(),
    images: ImageType[] = [],
    seen = new Set<number>(),
    protectedExtents: { offset: number; end: number }[] = [{ offset: 0, end: 8 }];
  const source: SourceStateType = { size, read };
  async function fetch(offset: number, length: number): Promise<Uint8Array> {
    extent(source, offset, length);
    reserve(opening, opened, length, Math.ceil(length / 65536));
    return await collect(source, offset, length, opening);
  }
  function meta(n: number): void {
    assertInteger(n, "GeoTIFF metadata");
    assertAtMost(n, policy.metadata - opened.metadataBytes, "GeoTIFF retained metadata");
    opened.metadataBytes += n;
  }
  const header = await fetch(0, 8);
  const little = header[0] === 73 && header[1] === 73;
  if (!little && !(header[0] === 77 && header[1] === 77)) throw invalid("Invalid TIFF byte-order marker.");
  const hd = createView(header), magic = hd.getUint16(2, little);
  if (magic !== 42) throw unsupported("Only classic TIFF identifier 42 is supported; BigTIFF is separate.");
  const widths = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
  let next = hd.getUint32(4, little);
  while (next !== 0) {
    opening.signal?.throwIfAborted();
    assertAtMost(images.length + 1, policy.images, "GeoTIFF images");
    if (next < 8 || next % 2 || seen.has(next)) throw invalid("Invalid or cyclic TIFF IFD pointer.");
    seen.add(next);
    meta(256);
    const count = createView(await fetch(next, 2)).getUint16(0, little);
    if (!count) throw invalid("Empty TIFF IFD.");
    assertAtMost(count, policy.entries, "GeoTIFF IFD entries");
    meta(product(count, 64));
    const ifdEnd = next + 2 + product(count, 12) + 4;
    if (ifdExtents.some((range) => next < range.end && ifdEnd > range.offset)) {
      throw invalid("TIFF IFD tables overlap.");
    }
    ifdExtents.push({ offset: next, end: ifdEnd });
    protectedExtents.push({ offset: next, end: ifdEnd });
    const table = await fetch(next + 2, product(count, 12) + 4),
      tv = createView(table),
      fields = new Map<number, FieldType>();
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
      extent(source, offset, length);
      if (length > 4 && (offset < 8 || offset % 2)) throw invalid("Unaligned TIFF field extent.");
      if (length > 4) protectedExtents.push({ offset, end: offset + length });
      fields.set(tag, { tag, type, count: n, offset, length });
      opened.entries++;
    }
    const cache = new Map<number, Uint8Array>();
    const bytes = async (tag: number): Promise<Uint8Array | undefined> => {
      const f = fields.get(tag);
      if (!f) return undefined;
      let b = cache.get(tag);
      if (b) return b;
      assertAtMost(f.length, policy.tag, "GeoTIFF known-tag bytes");
      meta(f.length);
      b = await fetch(f.offset, f.length);
      cache.set(tag, b);
      return b;
    };
    const numbers = async (tag: number, types: readonly number[]): Promise<number[] | undefined> => {
      const f = fields.get(tag);
      if (!f) return undefined;
      if (!types.includes(f.type)) throw invalid(`Unexpected TIFF type for tag ${tag}.`);
      const b = (await bytes(tag))!, v = createView(b), out: number[] = [];
      meta(product(f.count, 8));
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
    };
    const scalar = async (tag: number, fallback?: number): Promise<number> => {
      const n = await numbers(tag, [1, 3, 4]);
      if (!n) {
        if (fallback !== undefined) return fallback;
        throw invalid(`Missing required TIFF tag ${tag}.`);
      }
      if (n.length !== 1) throw invalid(`TIFF tag ${tag} requires one value.`);
      return n[0]!;
    };
    const width = await scalar(256), height = await scalar(257);
    if (!width || !height) throw invalid("TIFF image dimensions must be positive.");
    const samples = await scalar(277, 1);
    if (samples !== 1 && samples !== 3) throw unsupported("Only one or three raw sample bands are supported.");
    const photo = await scalar(262);
    if (![0, 1, 2].includes(photo) || (samples === 3) !== (photo === 2)) {
      throw unsupported("Only raw grayscale or three-band RGB is supported.");
    }
    for (const [tag, defaultValue] of [[259, 1], [266, 1], [274, 1], [284, 1], [317, 1]] as const) {
      if (await scalar(tag, defaultValue) !== 1) {
        throw unsupported(`TIFF tag ${tag} requires the selected uncompressed, untransformed profile.`);
      }
    }
    if (fields.has(330) || fields.has(338) || fields.has(32997) || fields.has(32998)) {
      throw unsupported("SubIFDs, extra samples and depth layouts are outside this profile.");
    }
    const flags = await scalar(254, 0);
    if (flags & ~1) throw unsupported("Mask and page subfiles are outside this profile.");
    const bits = await numbers(258, [3]) ?? [1], formats = await numbers(339, [3]) ?? Array<number>(samples).fill(1);
    if (
      bits.length !== samples || formats.length !== samples || bits.some((n) => n !== bits[0]) ||
      formats.some((n) => n !== formats[0])
    ) throw unsupported("Uniform explicit byte-aligned samples are required.");
    const sample = sampleOf(bits[0]!, formats[0]!),
      sampleBytes = bits[0]! / 8,
      bpp = product(samples, sampleBytes),
      tiled = [322, 323, 324, 325].some((tag) => fields.has(tag));
    if (tiled && [273, 278, 279].some((tag) => fields.has(tag))) throw invalid("TIFF mixes strip and tile authority.");
    const blockWidth = tiled ? await scalar(322) : width,
      blockHeight = tiled ? await scalar(323) : await scalar(278, 4294967295);
    if (!blockWidth || !blockHeight) throw invalid("TIFF block dimensions must be positive.");
    if (tiled && (blockWidth % 16 || blockHeight % 16)) throw invalid("TIFF tile dimensions must be multiples of 16.");
    const across = tiled ? Math.ceil(width / blockWidth) : 1,
      down = Math.ceil(height / blockHeight),
      chunks = product(across, down);
    assertAtMost(chunks, policy.chunks - opened.chunks, "GeoTIFF total chunks");
    meta(product(chunks, 24));
    const offsets = await numbers(tiled ? 324 : 273, tiled ? [4] : [3, 4]),
      lengths = await numbers(tiled ? 325 : 279, [3, 4]);
    if (!offsets || !lengths || offsets.length !== chunks || lengths.length !== chunks) {
      throw invalid("TIFF block table cardinality mismatch.");
    }
    for (let i = 0; i < chunks; i++) {
      const expected = product(blockWidth, tiled ? blockHeight : Math.min(blockHeight, height - i * blockHeight), bpp);
      if (!offsets[i] || lengths[i] !== expected) {
        throw unsupported("Sparse or non-exact uncompressed TIFF blocks are outside this profile.");
      }
      extent(source, offsets[i]!, expected);
    }
    // Sorting a bounded copied index detects ambiguous reuse without changing physical block order.
    const order = Uint32Array.from({ length: offsets.length }, (_, i) => i);
    order.sort((a, b) => offsets[a]! - offsets[b]!);
    for (let i = 1; i < order.length; i++) {
      const previous = order[i - 1]!, current = order[i]!;
      if (offsets[current]! < offsets[previous]! + lengths[previous]!) {
        throw unsupported("Overlapping TIFF blocks are outside this profile.");
      }
    }

    const directory = await numbers(34735, [3]);
    let geo: GeotiffGeoType;
    if (!directory) {
      if (!(flags & 1)) throw unsupported("Full-resolution image lacks GeoKeyDirectory metadata.");
      geo = Object.freeze({
        scope: "absent-reduced-image",
        keys: Object.freeze([]),
        pixelScale: Object.freeze([]),
        tiepoints: Object.freeze([]),
        transformation: Object.freeze([]),
        ascii: Object.freeze([]),
      });
    } else {
      if (directory.length < 4 || directory[0] !== 1 || directory[1] !== 1 || ![0, 1].includes(directory[2]!)) {
        throw unsupported("Only GeoTIFF directory version 1/revision 1/minor 0 or 1 is supported.");
      }
      const keyCount = directory[3]!;
      assertAtMost(keyCount, policy.keys, "GeoTIFF keys");
      const tail = 4 + product(keyCount, 4);
      if (tail > directory.length) throw invalid("Truncated GeoKeyDirectory.");
      meta(product(keyCount, 64));
      const doubles = await numbers(34736, [12]) ?? [],
        ascii = await bytes(34737) ?? new Uint8Array(),
        asciiField = fields.get(34737);
      if (
        asciiField &&
        (asciiField.type !== 2 || !ascii.length || ascii[ascii.length - 1] !== 0 ||
          ascii.subarray(0, -1).some((n) => n === 0 || n > 127))
      ) throw invalid("Invalid GeoASCII parameter storage.");
      const keys: GeotiffKeyType[] = [];
      let last = -1;
      for (let i = 0; i < keyCount; i++) {
        const at = 4 + i * 4,
          id = directory[at]!,
          location = directory[at + 1]!,
          count = directory[at + 2]!,
          offset = directory[at + 3]!;
        if (id <= last || !count) throw invalid("GeoKeys must be unique, increasing and nonempty.");
        last = id;
        let values: readonly number[] | string;
        if (location === 0) {
          if (count !== 1) throw invalid("Inline GeoKey requires one value.");
          meta(8);
          values = Object.freeze([offset]);
        } else if (location === 34735 || location === 34736) {
          const from = location === 34735 ? directory : doubles;
          if (offset > from.length || count > from.length - offset || (location === 34735 && offset < tail)) {
            throw invalid("GeoKey numeric parameters exceed their admitted storage.");
          }
          meta(product(count, 8));
          values = Object.freeze(from.slice(offset, offset + count));
        } else if (location === 34737) {
          if (offset > ascii.length - 1 || count > ascii.length - 1 - offset || ascii[offset + count - 1] !== 124) {
            throw invalid("GeoKey ASCII parameters lack an exact pipe-terminated extent.");
          }
          meta(product(count, 2));
          let text = "";
          for (let at = offset; at < offset + count; at += 4096) {
            text += String.fromCharCode(...ascii.subarray(at, Math.min(offset + count, at + 4096)));
          }
          values = text;
        } else throw unsupported("Unsupported GeoKey parameter tag.");
        keys.push(Object.freeze({ id, location, count, offset, values }));
      }
      const pixelScale = await numbers(33550, [12]) ?? [],
        tiepoints = await numbers(33922, [12]) ?? [],
        transformation = await numbers(34264, [12]) ?? [];
      if (
        (fields.has(33550) && pixelScale.length !== 3) ||
        (fields.has(33922) && (!tiepoints.length || tiepoints.length % 6)) ||
        (fields.has(34264) && transformation.length !== 16) ||
        [...pixelScale, ...tiepoints, ...transformation].some((n) => !Number.isFinite(n))
      ) throw invalid("Malformed GeoTIFF coordinate declarations.");
      if (transformation.length && (pixelScale.length || tiepoints.length)) {
        throw invalid("Conflicting GeoTIFF coordinate authorities.");
      }
      if (!(flags & 1) && (!transformation.length && (!pixelScale.length || !tiepoints.length))) {
        throw unsupported("Selected full-resolution georeferencing needs scale/tiepoint or model matrix.");
      }
      meta(product(ascii.length, 8));
      geo = Object.freeze({
        scope: "unresolved-declarations",
        revision: directory[2] as 0 | 1,
        keys: Object.freeze(keys),
        pixelScale: Object.freeze(pixelScale),
        tiepoints: Object.freeze(tiepoints),
        transformation: Object.freeze(transformation),
        ascii: Object.freeze(Array.from(ascii)),
      });
    }
    const known = new Set([
      254,
      256,
      257,
      258,
      259,
      262,
      266,
      273,
      274,
      277,
      278,
      279,
      284,
      317,
      322,
      323,
      324,
      325,
      33550,
      33922,
      339,
      34264,
      34735,
      34736,
      34737,
    ]);
    const descriptor: GeotiffImageType = Object.freeze({
      id: images.length,
      ifdOffset: next,
      width,
      height,
      samplesPerPixel: samples,
      sample,
      photometric: photo as 0 | 1 | 2,
      reduced: !!(flags & 1),
      layout: tiled ? "tiles" : "strips",
      blockWidth,
      blockHeight,
      blocks: chunks,
      geo,
      unknownTags: Object.freeze([...fields.keys()].filter((tag) => !known.has(tag))),
    });
    images.push({
      public: descriptor,
      offsets: Float64Array.from(offsets),
      lengths: Float64Array.from(lengths),
      bytes: sampleBytes,
      across,
    });
    opened.images++;
    opened.chunks += chunks;
    next = tv.getUint32(count * 12, little);
  }
  if (!images.length) throw invalid("TIFF has no image directory.");
  // A conservative profile prevents raster bytes from doubling as admitted structural authority.
  protectedExtents.sort((a, b) => a.offset - b.offset);
  const merged: { offset: number; end: number }[] = [];
  for (const range of protectedExtents) {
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
  return Object.freeze(
    new Raster({
      source,
      identity,
      stability,
      little,
      opening,
      images,
      work: Object.freeze({ ...opened }),
      policy: { pixels: policy.pixels, output: policy.output, spans: policy.spans },
    }),
  );
}

export type {
  Geotiff,
  GeotiffCallOptionsType,
  GeotiffGeoType,
  GeotiffImageType,
  GeotiffKeyType,
  GeotiffOpenOptionsType,
  GeotiffPlanType,
  GeotiffReadType,
  GeotiffSampleType,
  GeotiffValuesType,
  GeotiffWindowType,
  GeotiffWorkType,
} from "./types.ts";
