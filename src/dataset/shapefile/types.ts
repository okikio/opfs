/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Each supplied component is borrowed; names do not trigger sibling discovery. */
export interface ShapefileSourcesType {
  /** The `.shp` file. */
  readonly shp: ByteSource;
  /** The `.shx` index file, when there is one. */
  readonly shx?: ByteSource;
  /** The `.dbf` attribute file, when there is one. */
  readonly dbf?: ByteSource;
}

/** Literal stored geometry kinds; no coordinate projection or topology repair is implied. */
export type ShapefileKindType = "null" | "point" | "polyline" | "polygon" | "multipoint";

/** Generic quotas and parent cancellation remain authoritative through derived payload sources. */
export interface ShapefileCallOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Local safety policies are independent of the format's signed 32-bit management fields. */
export interface ShapefileOpenOptionsType extends ShapefileCallOptionsType {
  /** Shapefile profile that the reader supports. */
  readonly profile: "shp2d-dbf3";
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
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
  /** Metadata bytes that were read. */
  readonly metadataBytes: number;
  /** Records that were read. */
  readonly records: number;
  /** Points that were read. */
  readonly points: number;
  /** Parts that were read. */
  readonly parts: number;
  /** Index entries that were compared with the main file. */
  readonly indexChecks: number;
}

/** Physical feature identity preserves Null rows and the writer's one-based record number. */
export interface ShapefileFeatureType {
  /** Position of the feature in the file, from 0. */
  readonly id: number;
  /** Record number from the record header. */
  readonly recordNumber: number;
  /** Shape type. */
  readonly kind: ShapefileKindType;
  /** Size of the record content in bytes. */
  readonly size: number;
  /** Number of points. */
  readonly pointCount: number;
  /** Number of parts. */
  readonly partCount: number;
  /** Bounding box as `[xmin, ymin, xmax, ymax]`, when the shape type has one. */
  readonly bounds?: readonly [number, number, number, number];
}

/** Paging has independent result and descriptor-scan limits; no hidden geometry decode occurs. */
export interface ShapefilePageOptionsType extends ShapefileCallOptionsType {
  /** Position from an earlier page. Absent starts at the first feature. */
  readonly cursor?: number;
  /** Largest number of features on one page. */
  readonly limit?: number;
  /** Largest number of features to examine for one page. */
  readonly maxScanned?: number;
  /** Return only features of this shape type. */
  readonly kind?: ShapefileKindType;
}

/** Empty filtered pages can retain a continuing cursor. */
export interface ShapefilePageType {
  /** Features of this page. */
  readonly features: readonly ShapefileFeatureType[];
  /** Features that were examined. */
  readonly scanned: number;
  /** Position of the next page. Absent when no features follow. */
  readonly cursor?: number;
}

/** Raw field authority; names are unambiguous ASCII in this selected DBF3 profile. */
export interface ShapefileFieldType {
  /** Field name. */
  readonly name: string;
  /** dBASE field type. */
  readonly type: "C" | "N" | "F" | "L" | "D";
  /** Field width in bytes. */
  readonly width: number;
  /** Number of decimal places. */
  readonly decimals: number;
}

/** Owned fixed-width row. Field views alias this result's owned bytes, never the supplied source. */
export interface ShapefileAttributesType {
  /** Position of the record, from 0. */
  readonly id: number;
  /** True when the record has the deleted flag. */
  readonly deleted: boolean;
  /** Record bytes, as stored. */
  readonly bytes: Uint8Array;
  /** Bytes of each field, as stored. */
  readonly fields: readonly { readonly field: ShapefileFieldType; readonly bytes: Uint8Array }[];
  /** The format gives no checksum for these bytes. */
  readonly integrity: "not-provided";
  /** Work charged by this read. */
  readonly work: ShapefileWorkType;
}

/** Whole selected 2D feature; polygon rings retain stored order and winding. */
export interface ShapefileReadType {
  /** Position of the feature. */
  readonly id: number;
  /** Shape type. */
  readonly kind: ShapefileKindType;
  /** X and Y of each point, one after the other. */
  readonly xy: Float64Array;
  /** Index of the first point of each part. */
  readonly parts: Uint32Array;
  /** The format gives no checksum for these bytes. */
  readonly integrity: "not-provided";
  /** Work charged by this read. */
  readonly work: ShapefileWorkType;
}

/** Physical enumeration is complete within this profile; attributes and indexes have separate scopes. */
export interface Shapefile {
  /** Shapefile profile that the reader supports. */
  readonly profile: "shp2d-dbf3";
  /** What the reader can return: geometry only, or also raw attributes. */
  readonly scope: "geometry" | "geometry-and-raw-attributes";
  /** Number of features. */
  readonly featureCount: number;
  /** Shape type of the file. */
  readonly kind: ShapefileKindType;
  /** Bounding box as `[xmin, ymin, xmax, ymax]`. */
  readonly bounds: readonly [number, number, number, number];
  /** `cross-checked` when the `.shx` file was compared with the main file, else `absent`. */
  readonly index: "absent" | "cross-checked";
  /** Fields of the `.dbf` file. */
  readonly fields: readonly ShapefileFieldType[];
  /** Work charged while opening. */
  readonly work: ShapefileWorkType;
  /** The format gives no checksum for these bytes. */
  readonly integrity: "not-provided";
  /** Problems that the reader found and accepted. */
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
