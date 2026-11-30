/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Each supplied component is borrowed; names do not trigger sibling discovery. */
export interface ShapefileSourcesType {
  readonly shp: ByteSource;
  readonly shx?: ByteSource;
  readonly dbf?: ByteSource;
}

/** Literal stored geometry kinds; no coordinate projection or topology repair is implied. */
export type ShapefileKindType = "null" | "point" | "polyline" | "polygon" | "multipoint";

/** Generic quotas and parent cancellation remain authoritative through derived payload sources. */
export interface ShapefileCallOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** Local safety policies are independent of the format's signed 32-bit management fields. */
export interface ShapefileOpenOptionsType extends ShapefileCallOptionsType {
  readonly profile: "shp2d-dbf3";
  readonly allowUnverifiedSource?: boolean;
  /** Features retained: default 100,000; hard 1,000,000. */ readonly maxFeatures?: number;
  /** SHP record headers visited: default 1,000,000; hard 4,000,000. */ readonly maxRecords?: number;
  /** Retained descriptors/field metadata: default 8 MiB; hard 64 MiB. */ readonly maxMetadataBytes?: number;
  /** Points in one complete selected feature: default 65,536; hard 1,048,576. */ readonly maxPoints?: number;
  /** Parts in one selected feature: default 4096; hard 65,536. */ readonly maxParts?: number;
  /** Stored selected geometry bytes: default 16 MiB; hard 64 MiB. */ readonly maxFeatureBytes?: number;
  /** Raw DBF fields: default 128; hard 1024. */ readonly maxFields?: number;
  /** One raw DBF row: default 16 KiB; hard 64 KiB. */ readonly maxRowBytes?: number;
}

/** Counts repeated materialization, not only distinct physical bytes. */
export interface ShapefileWorkType extends FormatWorkType {
  readonly metadataBytes: number;
  readonly records: number;
  readonly points: number;
  readonly parts: number;
  readonly indexChecks: number;
}

/** Physical feature identity preserves Null rows and the writer's one-based record number. */
export interface ShapefileFeatureType {
  readonly id: number;
  readonly recordNumber: number;
  readonly kind: ShapefileKindType;
  readonly size: number;
  readonly pointCount: number;
  readonly partCount: number;
  readonly bounds?: readonly [number, number, number, number];
}

/** Paging has independent result and descriptor-scan limits; no hidden geometry decode occurs. */
export interface ShapefilePageOptionsType extends ShapefileCallOptionsType {
  readonly cursor?: number;
  readonly limit?: number;
  readonly maxScanned?: number;
  readonly kind?: ShapefileKindType;
}

/** Empty filtered pages can retain a continuing cursor. */
export interface ShapefilePageType {
  readonly features: readonly ShapefileFeatureType[];
  readonly scanned: number;
  readonly cursor?: number;
}

/** Raw field authority; names are unambiguous ASCII in this selected DBF3 profile. */
export interface ShapefileFieldType {
  readonly name: string;
  readonly type: "C" | "N" | "F" | "L" | "D";
  readonly width: number;
  readonly decimals: number;
}

/** Owned fixed-width row. Field views alias this result's owned bytes, never the supplied source. */
export interface ShapefileAttributesType {
  readonly id: number;
  readonly deleted: boolean;
  readonly bytes: Uint8Array;
  readonly fields: readonly { readonly field: ShapefileFieldType; readonly bytes: Uint8Array }[];
  readonly integrity: "not-provided";
  readonly work: ShapefileWorkType;
}

/** Whole selected 2D feature; polygon rings retain stored order and winding. */
export interface ShapefileReadType {
  readonly id: number;
  readonly kind: ShapefileKindType;
  readonly xy: Float64Array;
  readonly parts: Uint32Array;
  readonly integrity: "not-provided";
  readonly work: ShapefileWorkType;
}

/** Physical enumeration is complete within this profile; attributes and indexes have separate scopes. */
export interface Shapefile {
  readonly profile: "shp2d-dbf3";
  readonly scope: "geometry" | "geometry-and-raw-attributes";
  readonly featureCount: number;
  readonly kind: ShapefileKindType;
  readonly bounds: readonly [number, number, number, number];
  readonly index: "absent" | "cross-checked";
  readonly fields: readonly ShapefileFieldType[];
  readonly work: ShapefileWorkType;
  readonly integrity: "not-provided";
  readonly diagnostics: readonly string[];
  /**
   * Returns one page of feature records from the index.
   * @param options Page size and cursor.
   */
  features(options?: ShapefilePageOptionsType): ShapefilePageType;
  /**
   * Reads the geometry and attributes of feature `id`.
   * @param id Feature ID from the index.
   * @param options Limits and cancellation.
   */
  read(id: number, options?: ShapefileCallOptionsType): Promise<ShapefileReadType>;
  /** Absence of a supplied DBF returns undefined, not an invented attribute row. */ attributes(
    id: number,
    options?: ShapefileCallOptionsType,
  ): Promise<ShapefileAttributesType | undefined>;
  /** Stored geometry body, including its shape-type word. No implicit coordinate validation or checksum. */ source(
    id: number,
    options?: ShapefileCallOptionsType,
  ): ByteSource;
}
