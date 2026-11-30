/** The opened Shapefile: feature pages, geometry reads, raw DBF rows and stored geometry sources. @module */
import { resolveLimit } from "../../integer.ts";
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type {
  Shapefile,
  ShapefileAttributesType,
  ShapefileCallOptionsType,
  ShapefileFeatureType,
  ShapefileFieldType,
  ShapefileKindType,
  ShapefilePageOptionsType,
  ShapefilePageType,
  ShapefileReadType,
  ShapefileWorkType,
} from "./types.ts";
import { authority, collect, finite, fresh, kind, plan } from "./work.ts";
import type { AuthorityType, ColumnsType, SourceType } from "./work.ts";

/** What `openShapefile` hands to the layer after it has indexed every main record. */
export interface LayerStateType {
  readonly shp: SourceType;
  readonly dbf: SourceType | undefined;
  readonly indexed: boolean;
  /** The open call's budget owners and signal. Every later call charges them as its parents. */
  readonly opening: AuthorityType;
  /** Selected geometry limits from the open options. */
  readonly policy: { readonly feature: number; readonly points: number; readonly parts: number };
  readonly count: number;
  /** Record columns of 256 rows each. Row `id % 256` of column `id / 256` describes feature `id`. */
  readonly columns: readonly ColumnsType[];
  /** The main header's shape type. */
  readonly type: number;
  readonly bounds: readonly [number, number, number, number];
  readonly fields: readonly ShapefileFieldType[];
  /** Where DBF rows start and how long each row is. Both are zero without a DBF. */
  readonly rowStart: number;
  readonly rowLength: number;
  readonly work: ShapefileWorkType;
}

/** The physical location, shape type, counts and bounds of one main record. */
interface PhysicalType {
  offset: number;
  length: number;
  type: number;
  points: number;
  parts: number;
  bounds: [number, number, number, number];
}

/** The value `openShapefile` returns. Methods live on the prototype and state is in private fields. */
export class Layer implements Shapefile {
  readonly profile = "shp2d-dbf3" as const;
  readonly scope: Shapefile["scope"];
  readonly featureCount: number;
  readonly kind: ShapefileKindType;
  readonly bounds: readonly [number, number, number, number];
  readonly index: Shapefile["index"];
  readonly fields: readonly ShapefileFieldType[];
  readonly work: ShapefileWorkType;
  readonly integrity = "not-provided" as const;
  readonly diagnostics: readonly string[] = Object.freeze([
    "CRS and DBF text encoding are unknown; no sidecars are discovered or interpreted.",
    "Main header bounds and polygon topology are not recomputed/validated across the complete dataset.",
    "Component byte/row consistency is not proof of an atomic publication or common owner.",
  ]);
  readonly #state: LayerStateType;

  constructor(state: LayerStateType) {
    this.#state = state;
    this.scope = state.dbf ? "geometry-and-raw-attributes" : "geometry";
    this.featureCount = state.count;
    this.kind = kind(state.type);
    this.bounds = state.bounds;
    this.index = state.indexed ? "cross-checked" : "absent";
    this.fields = state.fields;
    this.work = state.work;
  }

  features(inputCall: ShapefilePageOptionsType = {}): ShapefilePageType {
    const count = this.#state.count;
    const call = { ...inputCall }, auth = authority(call, this.#state.opening);
    auth.signal?.throwIfAborted();
    let at = call.cursor ?? 0;
    assertInteger(at, "Shapefile cursor");
    if (at > count) throw new RangeError("Shapefile cursor exceeds features.");
    const take = resolveLimit(call.limit, 256, 4096, "Shapefile page results"),
      scan = resolveLimit(call.maxScanned, 8192, 65536, "Shapefile page scans");
    if (!take || !scan) throw new RangeError("Shapefile page bounds must be positive.");
    if (call.kind !== undefined && !["null", "point", "polyline", "polygon", "multipoint"].includes(call.kind)) {
      throw new TypeError("Unknown Shapefile kind filter.");
    }
    const features: ShapefileFeatureType[] = [];
    let scanned = 0;
    while (at < count && features.length < take && scanned < scan) {
      auth.signal?.throwIfAborted();
      const f = this.#descriptor(at++);
      scanned++;
      if (call.kind !== undefined && f.kind !== call.kind) continue;
      features.push(f);
    }
    return Object.freeze({ features: Object.freeze(features), scanned, ...(at < count ? { cursor: at } : {}) });
  }

  read(id: number, call: ShapefileCallOptionsType = {}): Promise<ShapefileReadType> {
    return this.#selected(id, { ...call });
  }

  async attributes(id: number, inputCall: ShapefileCallOptionsType = {}): Promise<ShapefileAttributesType | undefined> {
    const { dbf, opening, rowStart, rowLength, fields } = this.#state;
    const auth = authority({ ...inputCall }, opening), work = fresh();
    this.#physical(id);
    auth.signal?.throwIfAborted();
    if (!dbf) return undefined;
    plan(auth, work, dbf, rowStart + id * rowLength, rowLength, rowLength);
    const bytes = await collect(auth, dbf, rowStart + id * rowLength, rowLength);
    if (bytes[0] !== 0x20 && bytes[0] !== 0x2a) {
      throw invalid("DBF3 row deletion flag is neither active nor deleted.");
    }
    let at = 1;
    const values = fields.map((field) => {
      const value = { field, bytes: bytes.subarray(at, at + field.width) };
      at += field.width;
      return Object.freeze(value);
    });
    auth.signal?.throwIfAborted();
    return {
      id,
      deleted: bytes[0] === 0x2a,
      bytes,
      fields: Object.freeze(values),
      integrity: "not-provided",
      work: { ...work },
    };
  }

  source(id: number, call: ShapefileCallOptionsType = {}): ByteSource {
    const { shp, opening, policy } = this.#state;
    const auth = authority({ ...call }, opening);
    auth.signal?.throwIfAborted();
    const p = this.#physical(id);
    return {
      size: p.length,
      ...(shp.identity === undefined
        ? {}
        : { identity: JSON.stringify(["shapefile", shp.identity, "geometry-record", p.offset, p.length]) }),
      ...(shp.stability === undefined ? {} : { stability: shp.stability }),
      async read(offset, length, inputRead = {}) {
        const child = authority({ ...inputRead }, auth), work = fresh();
        assertInteger(offset, "Shapefile stored interval offset");
        assertInteger(length, "Shapefile stored interval length");
        if (offset > p.length || length > p.length - offset) {
          throw new RangeError("Shapefile stored interval exceeds record.");
        }
        assertAtMost(length, policy.feature, "Shapefile source interval bytes");
        plan(child, work, shp, p.offset + offset, length, length);
        return await collect(child, shp, p.offset + offset, length);
      },
    };
  }

  /** Reads the column row of feature `id`. */
  #physical(id: number): PhysicalType {
    assertInteger(id, "Shapefile feature id");
    if (id >= this.#state.count) throw new RangeError("Unknown Shapefile feature id.");
    const c = this.#state.columns[Math.floor(id / 256)]!, i = id % 256;
    return {
      offset: c.offset[i]!,
      length: c.length[i]!,
      type: c.type[i]!,
      points: c.points[i]!,
      parts: c.parts[i]!,
      bounds: [c.bounds[i * 4]!, c.bounds[i * 4 + 1]!, c.bounds[i * 4 + 2]!, c.bounds[i * 4 + 3]!],
    };
  }

  /** Builds the public descriptor of feature `id`. */
  #descriptor(id: number): ShapefileFeatureType {
    const p = this.#physical(id);
    return Object.freeze({
      id,
      recordNumber: id + 1,
      kind: kind(p.type),
      size: p.length,
      pointCount: p.points,
      partCount: p.parts,
      ...(p.type === 0 ? {} : { bounds: Object.freeze(p.bounds) }),
    });
  }

  /** Admit complete stored geometry and returned typed columns before any selected payload allocation. */
  async #selected(id: number, call: ShapefileCallOptionsType): Promise<ShapefileReadType> {
    const { shp, opening, policy } = this.#state;
    const auth = authority({ ...call }, opening), work = fresh(), p = this.#physical(id);
    assertAtMost(p.length, policy.feature, "Shapefile selected geometry bytes");
    assertAtMost(p.points, policy.points, "Shapefile selected points");
    assertAtMost(p.parts, policy.parts, "Shapefile selected parts");
    plan(auth, work, shp, p.offset, p.length, p.points * 16 + p.parts * 4);
    const bytes = await collect(auth, shp, p.offset, p.length), d = createView(bytes);
    if (d.getInt32(0, true) !== p.type) throw invalid("Shapefile selected record type changed.");
    const xy = new Float64Array(p.points * 2),
      parts = new Uint32Array(p.parts),
      pointAt = p.type === 1 ? 4 : p.type === 8 ? 40 : 44 + p.parts * 4;
    for (let i = 0; i < p.parts; i++) {
      auth.signal?.throwIfAborted();
      const start = d.getInt32(44 + i * 4, true);
      if (start < 0 || start >= p.points || i === 0 && start !== 0 || i > 0 && start <= parts[i - 1]!) {
        throw invalid("Shapefile part starts are not strictly increasing from zero.");
      }
      parts[i] = start;
      work.parts++;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < p.points; i++) {
      auth.signal?.throwIfAborted();
      const x = finite(d.getFloat64(pointAt + i * 16, true)), y = finite(d.getFloat64(pointAt + i * 16 + 8, true));
      xy[i * 2] = x;
      xy[i * 2 + 1] = y;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      work.points++;
    }
    if (p.points && [minX, minY, maxX, maxY].some((v, i) => v !== p.bounds[i])) {
      throw invalid("Shapefile selected bounds do not match complete coordinates.");
    }
    for (let i = 0; i < p.parts; i++) {
      const start = parts[i]!, stop = parts[i + 1] ?? p.points;
      if (stop - start < (p.type === 5 ? 4 : 2)) throw invalid("Shapefile line/ring has too few points.");
      if (p.type === 5 && (xy[start * 2] !== xy[(stop - 1) * 2] || xy[start * 2 + 1] !== xy[(stop - 1) * 2 + 1])) {
        throw invalid("Shapefile polygon ring is not closed.");
      }
    }
    auth.signal?.throwIfAborted();
    return { id, kind: kind(p.type), xy, parts, integrity: "not-provided", work: { ...work } };
  }
}
