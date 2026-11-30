/** Bounded classic GeoTIFF metadata and uncompressed raw raster windows. @module */
import { resolveLimit } from "../../integer.ts";
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { Geotiff, GeotiffImageType, GeotiffOpenOptionsType } from "./types.ts";
import { Raster } from "./raster.ts";
import { authority, fresh, product, sampleOf } from "./work.ts";
import type { ImageType, SourceStateType } from "./work.ts";
import { checkBlocks, checkStructure, Cursor, Fields, readTable } from "./ifd.ts";
import type { RangeType } from "./ifd.ts";
import { readGeo } from "./geo.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Resolved open limits. Each one is the caller's value, the default, or an error past the hard maximum. */
interface PolicyType {
  images: number;
  entries: number;
  chunks: number;
  metadata: number;
  tag: number;
  keys: number;
  pixels: number;
  output: number;
  spans: number;
}

/** Tags this profile reads. Every other tag is reported in `unknownTags`. */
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
  const policy: PolicyType = {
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
  const opening = authority(options), opened = fresh(), source: SourceStateType = { size, read };
  const cursor = new Cursor(source, opening, opened, policy.metadata);
  const images: ImageType[] = [], seen = new Set<number>(), tables: RangeType[] = [];
  const protect: RangeType[] = [{ offset: 0, end: 8 }];
  const header = await cursor.fetch(0, 8);
  const little = header[0] === 73 && header[1] === 73;
  if (!little && !(header[0] === 77 && header[1] === 77)) throw invalid("Invalid TIFF byte-order marker.");
  const hd = createView(header), magic = hd.getUint16(2, little);
  if (magic !== 42) throw unsupported("Only classic TIFF identifier 42 is supported; BigTIFF is separate.");
  let next = hd.getUint32(4, little);
  while (next !== 0) {
    opening.signal?.throwIfAborted();
    assertAtMost(images.length + 1, policy.images, "GeoTIFF images");
    if (next < 8 || next % 2 || seen.has(next)) throw invalid("Invalid or cyclic TIFF IFD pointer.");
    seen.add(next);
    cursor.meta(256);
    const count = createView(await cursor.fetch(next, 2)).getUint16(0, little);
    if (!count) throw invalid("Empty TIFF IFD.");
    assertAtMost(count, policy.entries, "GeoTIFF IFD entries");
    cursor.meta(product(count, 64));
    const end = next + 2 + product(count, 12) + 4;
    if (tables.some((range) => next < range.end && end > range.offset)) throw invalid("TIFF IFD tables overlap.");
    tables.push({ offset: next, end });
    protect.push({ offset: next, end });
    const table = await readTable(cursor, little, next, count, protect);
    const fields = new Fields(table.map, cursor, little, policy.tag);
    const image = await readImage(fields, cursor, policy, next, images.length);
    images.push(image);
    opened.images++;
    opened.chunks += image.public.blocks;
    next = table.next;
  }
  if (!images.length) throw invalid("TIFF has no image directory.");
  checkStructure(images, protect);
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

/**
 * Read one image of the raw profile from its IFD fields.
 *
 * Checks the sample layout, the strip or tile table and the geo declarations, in that order, so the charged work
 * matches the order of the reads.
 */
async function readImage(
  fields: Fields,
  cursor: Cursor,
  policy: PolicyType,
  ifdOffset: number,
  id: number,
): Promise<ImageType> {
  const width = await fields.scalar(256), height = await fields.scalar(257);
  if (!width || !height) throw invalid("TIFF image dimensions must be positive.");
  const samples = await fields.scalar(277, 1);
  if (samples !== 1 && samples !== 3) throw unsupported("Only one or three raw sample bands are supported.");
  const photo = await fields.scalar(262);
  if (![0, 1, 2].includes(photo) || (samples === 3) !== (photo === 2)) {
    throw unsupported("Only raw grayscale or three-band RGB is supported.");
  }
  for (const [tag, defaultValue] of [[259, 1], [266, 1], [274, 1], [284, 1], [317, 1]] as const) {
    if (await fields.scalar(tag, defaultValue) !== 1) {
      throw unsupported(`TIFF tag ${tag} requires the selected uncompressed, untransformed profile.`);
    }
  }
  if (fields.has(330) || fields.has(338) || fields.has(32997) || fields.has(32998)) {
    throw unsupported("SubIFDs, extra samples and depth layouts are outside this profile.");
  }
  const flags = await fields.scalar(254, 0);
  if (flags & ~1) throw unsupported("Mask and page subfiles are outside this profile.");
  const bits = await fields.numbers(258, [3]) ?? [1],
    formats = await fields.numbers(339, [3]) ?? Array<number>(samples).fill(1);
  if (
    bits.length !== samples || formats.length !== samples || bits.some((n) => n !== bits[0]) ||
    formats.some((n) => n !== formats[0])
  ) throw unsupported("Uniform explicit byte-aligned samples are required.");
  const sample = sampleOf(bits[0]!, formats[0]!),
    sampleBytes = bits[0]! / 8,
    bpp = product(samples, sampleBytes),
    tiled = [322, 323, 324, 325].some((tag) => fields.has(tag));
  if (tiled && [273, 278, 279].some((tag) => fields.has(tag))) throw invalid("TIFF mixes strip and tile authority.");
  const blockWidth = tiled ? await fields.scalar(322) : width,
    blockHeight = tiled ? await fields.scalar(323) : await fields.scalar(278, 4294967295);
  if (!blockWidth || !blockHeight) throw invalid("TIFF block dimensions must be positive.");
  if (tiled && (blockWidth % 16 || blockHeight % 16)) throw invalid("TIFF tile dimensions must be multiples of 16.");
  const across = tiled ? Math.ceil(width / blockWidth) : 1,
    down = Math.ceil(height / blockHeight),
    chunks = product(across, down);
  assertAtMost(chunks, policy.chunks - cursor.opened.chunks, "GeoTIFF total chunks");
  cursor.meta(product(chunks, 24));
  const offsets = await fields.numbers(tiled ? 324 : 273, tiled ? [4] : [3, 4]),
    lengths = await fields.numbers(tiled ? 325 : 279, [3, 4]);
  if (!offsets || !lengths || offsets.length !== chunks || lengths.length !== chunks) {
    throw invalid("TIFF block table cardinality mismatch.");
  }
  checkBlocks(
    cursor.source,
    offsets,
    lengths,
    (i) => product(blockWidth, tiled ? blockHeight : Math.min(blockHeight, height - i * blockHeight), bpp),
  );
  const geo = await readGeo(fields, flags, policy.keys, cursor);
  const descriptor: GeotiffImageType = Object.freeze({
    id,
    ifdOffset,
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
    unknownTags: Object.freeze(fields.tags().filter((tag) => !known.has(tag))),
  });
  return {
    public: descriptor,
    offsets: Float64Array.from(offsets),
    lengths: Float64Array.from(lengths),
    bytes: sampleBytes,
    across,
  };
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
