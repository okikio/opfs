/** Bounded 2D Shapefile geometry and explicitly supplied raw DBF rows. @module */
import { resolveLimit } from "../../integer.ts";
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { Shapefile, ShapefileFieldType, ShapefileOpenOptionsType, ShapefileSourcesType } from "./types.ts";
import { Layer } from "./layer.ts";
import { authority, box, capture, collect, finite, fresh, kind, plan, words, zeros } from "./work.ts";
import type { ColumnsType, SourceType } from "./work.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Index supplied components without following paths, converting CRS or silently decoding DBF values. */
export async function openShapefile(
  input: ShapefileSourcesType,
  inputOptions: ShapefileOpenOptionsType,
): Promise<Shapefile> {
  const options = { ...inputOptions };
  if (options.profile !== "shp2d-dbf3") throw new TypeError("Select shp2d-dbf3 explicitly.");
  // Capture every component before the first asynchronous source callback.
  const supplied = { ...input },
    shp = capture(supplied.shp, options.allowUnverifiedSource === true),
    shx = supplied.shx ? capture(supplied.shx, options.allowUnverifiedSource === true) : undefined,
    dbf = supplied.dbf ? capture(supplied.dbf, options.allowUnverifiedSource === true) : undefined;
  const policy = {
    features: resolveLimit(options.maxFeatures, 100000, 1000000, "Shapefile features"),
    records: resolveLimit(options.maxRecords, 1000000, 4000000, "Shapefile record visits"),
    metadata: resolveLimit(options.maxMetadataBytes, 8 << 20, 64 << 20, "Shapefile retained metadata"),
    points: resolveLimit(options.maxPoints, 65536, 1048576, "Shapefile selected points"),
    parts: resolveLimit(options.maxParts, 4096, 65536, "Shapefile selected parts"),
    feature: resolveLimit(options.maxFeatureBytes, 16 << 20, 64 << 20, "Shapefile selected geometry bytes"),
    fields: resolveLimit(options.maxFields, 128, 1024, "Shapefile DBF fields"),
    row: resolveLimit(options.maxRowBytes, 16 << 10, 64 << 10, "Shapefile DBF row"),
  };
  const opening = authority(options), opened = fresh();
  function meta(n: number): void {
    assertInteger(n, "Shapefile metadata");
    assertAtMost(n, policy.metadata - opened.metadataBytes, "Shapefile retained metadata");
    opened.metadataBytes += n;
  }
  async function metadata(source: SourceType, offset: number, length: number): Promise<Uint8Array> {
    plan(opening, opened, source, offset, length);
    return await collect(opening, source, offset, length);
  }
  async function header(source: SourceType): Promise<Uint8Array> {
    if (source.size < 100) throw invalid("Shapefile component header is shorter than 100 bytes.");
    const raw = await metadata(source, 0, 100), d = createView(raw);
    if (d.getInt32(0, false) !== 9994 || d.getInt32(28, true) !== 1000) {
      throw invalid("Shapefile code/version mismatch.");
    }
    zeros(raw.subarray(4, 24), "Shapefile reserved header words");
    if (words(d, 24) !== source.size) {
      throw invalid("Shapefile declared file length does not match supplied component.");
    }
    kind(d.getInt32(32, true));
    box(d, 36);
    for (let at = 68; at < 100; at += 8) {
      if (d.getFloat64(at, true) !== 0) throw unsupported("Measured/Z header bounds are outside the 2D profile.");
    }
    return raw;
  }
  const head = await header(shp),
    hd = createView(head),
    type = hd.getInt32(32, true),
    bounds = Object.freeze(box(hd, 36));
  const columns: ColumnsType[] = [];
  let count = 0;
  let at = 100;
  while (at < shp.size) {
    assertAtMost(++opened.records, policy.records, "Shapefile record visits");
    assertAtMost(count + 1, policy.features, "Shapefile feature count");
    if (shp.size - at < 12) throw invalid("Truncated Shapefile record header/body.");
    const r = createView(await metadata(shp, at, 8));
    if (r.getInt32(0, false) !== count + 1) {
      throw invalid("Shapefile record numbers must begin at 1 and increase by 1.");
    }
    const length = words(r, 4), offset = at + 8;
    if (length < 4 || length > shp.size - offset) throw invalid("Shapefile record extent exceeds main file.");
    const prefix = createView(await metadata(shp, offset, Math.min(length, type === 8 ? 40 : 44))),
      t = prefix.getInt32(0, true);
    kind(t);
    if (t !== 0 && t !== type) throw invalid("Non-null Shapefile record type differs from main header.");
    let points = 0, parts = 0, b: [number, number, number, number] = [0, 0, 0, 0], expected = 4;
    if (t === 1) {
      if (length !== 20) throw invalid("Shapefile Point body must be exactly 20 bytes.");
      const x = finite(prefix.getFloat64(4, true)), y = finite(prefix.getFloat64(12, true));
      points = 1;
      b = [x, y, x, y];
      expected = 20;
    } else if (t === 8 || t === 3 || t === 5) {
      if (length < (t === 8 ? 40 : 44)) throw invalid("Truncated Shapefile geometry counts.");
      b = box(prefix, 4);
      if (t === 8) {
        points = prefix.getInt32(36, true);
        expected = 40 + points * 16;
      } else {
        parts = prefix.getInt32(36, true);
        points = prefix.getInt32(40, true);
        expected = 44 + parts * 4 + points * 16;
      }
      if (points <= 0 || parts < 0 || (t !== 8 && parts === 0)) {
        throw invalid("Shapefile geometry counts must be positive.");
      }
    }
    if (length !== expected) throw invalid("Shapefile geometry count/body extent mismatch.");
    if (count % 256 === 0) {
      const n = Math.min(256, policy.features - count);
      meta(n * 64);
      columns.push({
        offset: new Float64Array(n),
        length: new Float64Array(n),
        type: new Uint8Array(n),
        points: new Uint32Array(n),
        parts: new Uint32Array(n),
        bounds: new Float64Array(n * 4),
      });
    }
    const c = columns[Math.floor(count / 256)]!, i = count % 256;
    c.offset[i] = offset;
    c.length[i] = length;
    c.type[i] = t;
    c.points[i] = points;
    c.parts[i] = parts;
    c.bounds.set(b, i * 4);
    count++;
    at = offset + length;
  }
  if (shx) {
    const indexHeader = await header(shx);
    for (let i = 0; i < 100; i++) {
      if ((i < 24 || i >= 28) && indexHeader[i] !== head[i]) {
        throw invalid("Shapefile index header differs from main header.");
      }
    }
    if (shx.size !== 100 + count * 8) throw invalid("Shapefile index entry count differs from physical main records.");
    plan(opening, opened, shx, 100, count * 8);
    for (let n = 0; n < count; n += 8192) {
      const raw = await collect(opening, shx, 100 + n * 8, Math.min(8192, count - n) * 8), d = createView(raw);
      for (let j = 0; j < raw.length / 8; j++) {
        const c = columns[Math.floor((n + j) / 256)]!, i = (n + j) % 256;
        if (words(d, j * 8) !== c.offset[i]! - 8 || words(d, j * 8 + 4) !== c.length[i]!) {
          throw invalid("Shapefile index tuple differs from main record.");
        }
        opened.indexChecks++;
      }
    }
  }
  const fields: ShapefileFieldType[] = [];
  let rowLength = 0, rowStart = 0;
  if (dbf) {
    if (dbf.size < 33) throw invalid("DBF3 component is shorter than its header.");
    const raw = await metadata(dbf, 0, 32), d = createView(raw);
    if (raw[0] !== 3) throw unsupported("Only the inspected DBF version 03 writer profile is supported.");
    zeros(raw.subarray(12, 32), "DBF3 header flags/reserved bytes");
    if (d.getUint32(4, true) !== count) throw invalid("DBF physical row count differs from SHP feature count.");
    rowStart = d.getUint16(8, true);
    rowLength = d.getUint16(10, true);
    if (rowStart < 33 || (rowStart - 33) % 32 !== 0 || !rowLength) throw invalid("Invalid DBF3 header/row extent.");
    const n = (rowStart - 33) / 32;
    assertAtMost(n, policy.fields, "Shapefile DBF fields");
    assertAtMost(rowLength, policy.row, "Shapefile DBF row bytes");
    if (!n) throw unsupported("DBF3 profile requires at least one field.");
    if (rowStart > dbf.size || count * rowLength > dbf.size - rowStart) throw invalid("DBF3 rows exceed component.");
    const tail = dbf.size - rowStart - count * rowLength;
    if (tail > 1) throw invalid("Unexpected DBF3 trailing bytes.");
    if (tail && (await metadata(dbf, dbf.size - 1, 1))[0] !== 0x1a) throw invalid("Unexpected DBF3 EOF marker.");
    meta(n * 96);
    const table = await metadata(dbf, 32, rowStart - 32);
    if (table[table.length - 1] !== 13) throw invalid("DBF3 field header lacks 0x0d terminator.");
    const names = new Set<string>();
    let width = 1;
    for (let i = 0; i < n; i++) {
      const f = table.subarray(i * 32, i * 32 + 32), end = f.subarray(0, 11).indexOf(0);
      if (end < 1 || end > 10) throw unsupported("DBF3 field names require 1–10 ASCII bytes and NUL padding.");
      zeros(f.subarray(end, 11), "DBF3 name padding");
      if (f.subarray(0, end).some((c) => c < 33 || c > 126)) {
        throw unsupported("Non-ASCII/control DBF3 field names are outside this profile.");
      }
      const name = String.fromCharCode(...f.subarray(0, end));
      if (names.has(name)) throw invalid("Duplicate DBF3 field name.");
      names.add(name);
      const fieldType = String.fromCharCode(f[11]!);
      if (!["C", "N", "F", "L", "D"].includes(fieldType)) {
        throw unsupported("Memo or other DBF field types are outside this raw-row profile.");
      }
      zeros(f.subarray(12, 16), "DBF3 field address");
      zeros(f.subarray(18, 32), "DBF3 field reserved bytes");
      if (!f[16]) throw invalid("DBF3 field width is zero.");
      const field = Object.freeze({
        name,
        type: fieldType as ShapefileFieldType["type"],
        width: f[16]!,
        decimals: f[17]!,
      });
      fields.push(field);
      width += field.width;
      meta(name.length * 2);
    }
    if (width !== rowLength) throw invalid("DBF3 field widths do not sum to its row length.");
  }
  const fieldList = Object.freeze(fields);
  opening.signal?.throwIfAborted();
  return Object.freeze(
    new Layer({
      shp,
      dbf,
      indexed: shx !== undefined,
      opening,
      policy: { feature: policy.feature, points: policy.points, parts: policy.parts },
      count,
      columns,
      type,
      bounds,
      fields: fieldList,
      rowStart,
      rowLength,
      work: Object.freeze({ ...opened }),
    }),
  );
}

export type {
  Shapefile,
  ShapefileAttributesType,
  ShapefileCallOptionsType,
  ShapefileFeatureType,
  ShapefileFieldType,
  ShapefileKindType,
  ShapefileOpenOptionsType,
  ShapefilePageOptionsType,
  ShapefilePageType,
  ShapefileReadType,
  ShapefileSourcesType,
  ShapefileWorkType,
} from "./types.ts";
