/**
 * GeoKeyDirectory parsing for one GeoTIFF image.
 *
 * The result keeps the declarations as written. It does not resolve coordinate reference systems, because that needs
 * EPSG data this package does not ship.
 *
 * @module
 */
import { assertAtMost } from "../../format/budget.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { GeotiffGeoType, GeotiffKeyType } from "./types.ts";
import { product } from "./work.ts";
import type { Cursor, Fields } from "./ifd.ts";

/** Geo metadata of a reduced-resolution image that has no GeoKeyDirectory. */
const absent: GeotiffGeoType = Object.freeze({
  scope: "absent-reduced-image",
  keys: Object.freeze([]),
  pixelScale: Object.freeze([]),
  tiepoints: Object.freeze([]),
  transformation: Object.freeze([]),
  ascii: Object.freeze([]),
});

/**
 * Read the geo declarations of one IFD.
 *
 * A full-resolution image (bit 0 of `flags` clear) must have a GeoKeyDirectory and either a model matrix or a
 * scale and tiepoints. A reduced image may have no directory. Every retained value is charged to `cursor`.
 *
 * @throws FormatError with an `invalid` kind for malformed directories, keys or coordinate tags, and an
 * `unsupported` kind for directory versions or parameter locations outside this profile.
 */
export async function readGeo(fields: Fields, flags: number, maxKeys: number, cursor: Cursor): Promise<GeotiffGeoType> {
  const directory = await fields.numbers(34735, [3]);
  if (!directory) {
    if (!(flags & 1)) throw unsupported("Full-resolution image lacks GeoKeyDirectory metadata.");
    return absent;
  }
  if (directory.length < 4 || directory[0] !== 1 || directory[1] !== 1 || ![0, 1].includes(directory[2]!)) {
    throw unsupported("Only GeoTIFF directory version 1/revision 1/minor 0 or 1 is supported.");
  }
  const keyCount = directory[3]!;
  assertAtMost(keyCount, maxKeys, "GeoTIFF keys");
  const tail = 4 + product(keyCount, 4);
  if (tail > directory.length) throw invalid("Truncated GeoKeyDirectory.");
  cursor.meta(product(keyCount, 64));
  const doubles = await fields.numbers(34736, [12]) ?? [],
    ascii = await fields.bytes(34737) ?? new Uint8Array(),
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
      cursor.meta(8);
      values = Object.freeze([offset]);
    } else if (location === 34735 || location === 34736) {
      const from = location === 34735 ? directory : doubles;
      if (offset > from.length || count > from.length - offset || (location === 34735 && offset < tail)) {
        throw invalid("GeoKey numeric parameters exceed their admitted storage.");
      }
      cursor.meta(product(count, 8));
      values = Object.freeze(from.slice(offset, offset + count));
    } else if (location === 34737) {
      if (offset > ascii.length - 1 || count > ascii.length - 1 - offset || ascii[offset + count - 1] !== 124) {
        throw invalid("GeoKey ASCII parameters lack an exact pipe-terminated extent.");
      }
      cursor.meta(product(count, 2));
      let text = "";
      for (let at = offset; at < offset + count; at += 4096) {
        text += String.fromCharCode(...ascii.subarray(at, Math.min(offset + count, at + 4096)));
      }
      values = text;
    } else throw unsupported("Unsupported GeoKey parameter tag.");
    keys.push(Object.freeze({ id, location, count, offset, values }));
  }
  const pixelScale = await fields.numbers(33550, [12]) ?? [],
    tiepoints = await fields.numbers(33922, [12]) ?? [],
    transformation = await fields.numbers(34264, [12]) ?? [];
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
  cursor.meta(product(ascii.length, 8));
  return Object.freeze({
    scope: "unresolved-declarations",
    revision: directory[2] as 0 | 1,
    keys: Object.freeze(keys),
    pixelScale: Object.freeze(pixelScale),
    tiepoints: Object.freeze(tiepoints),
    transformation: Object.freeze(transformation),
    ascii: Object.freeze(Array.from(ascii)),
  });
}
