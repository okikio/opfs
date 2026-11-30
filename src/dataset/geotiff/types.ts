/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Opening limits remain lifetime owners through selected reads and derived block sources. */
export interface GeotiffCallOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Local policy ceilings are separate from classic TIFF's unsigned 32-bit fields. */
export interface GeotiffOpenOptionsType extends GeotiffCallOptionsType {
  /** GeoTIFF profile that the reader supports. */
  readonly profile: "classic-geotiff-raw";
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
  /** Main-chain images: default 64; hard 1024. */ readonly maxImages?: number;
  /** Entries in one IFD: default 1024; hard 8192. */ readonly maxEntries?: number;
  /** Total stored chunk descriptors: default 65,536; hard 1,048,576. */ readonly maxChunks?: number;
  /** Retained metadata policy: default 8 MiB; hard 64 MiB. */ readonly maxMetadataBytes?: number;
  /** One admitted known-tag value: default 1 MiB; hard 16 MiB. */ readonly maxTagBytes?: number;
  /** GeoKeys per image: default 1024; hard 8192. */ readonly maxKeys?: number;
  /** Pixels in one window: default 1,048,576; hard 16,777,216. */ readonly maxPixels?: number;
  /** Returned window or raw block interval bytes: default 16 MiB; hard 64 MiB. */ readonly maxWindowBytes?: number;
  /** Planned row spans: default 65,536; hard 1,048,576. */ readonly maxSpans?: number;
}

/** No projection registry is consulted. Numeric codes remain declarations. */
export interface GeotiffKeyType {
  /** GeoKey ID. */
  readonly id: number;
  /** Tag that holds the value, or `0` when the value is in the key entry. */
  readonly location: number;
  /** Number of values. */
  readonly count: number;
  /** Index of the first value in the tag, or the value itself when `location` is `0`. */
  readonly offset: number;
  /** The values. */
  readonly values: readonly number[] | string;
}

/** Raw geospatial authority, not resolved CRS or transformed world bounds. */
export interface GeotiffGeoType {
  /** `unresolved-declarations` when the keys are not interpreted, `absent-reduced-image` for a reduced image without geo tags. */
  readonly scope: "unresolved-declarations" | "absent-reduced-image";
  /** GeoKey directory revision, when there is one. */
  readonly revision?: 0 | 1;
  /** GeoKeys of the image. */
  readonly keys: readonly GeotiffKeyType[];
  /** Values of ModelPixelScaleTag. */
  readonly pixelScale: readonly number[];
  /** Values of ModelTiepointTag. */
  readonly tiepoints: readonly number[];
  /** Values of ModelTransformationTag. */
  readonly transformation: readonly number[];
  /** Values of GeoAsciiParamsTag, as bytes. */
  readonly ascii: readonly number[];
}

/** Numeric sample values retain NaN and negative-zero semantics; raw blocks retain exact payload bits. */
export type GeotiffValuesType =
  | Uint8Array
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array
  | Float32Array
  | Float64Array;

/** Sample formats the reader can decode: unsigned or signed integers of 8 to 32 bits, or 32-bit and 64-bit floats. */
export type GeotiffSampleType = "u8" | "u16" | "i16" | "u32" | "i32" | "f32" | "f64";

/** Frozen public descriptor; nested arrays cannot alter the private chunk index. */
export interface GeotiffImageType {
  /** Position of the image in the file, from 0. */
  readonly id: number;
  /** Byte offset of the IFD. */
  readonly ifdOffset: number;
  /** Width in pixels. */
  readonly width: number;
  /** Height in pixels. */
  readonly height: number;
  /** Samples per pixel. */
  readonly samplesPerPixel: 1 | 3;
  /** Sample format and size. */
  readonly sample: GeotiffSampleType;
  /** 0=WhiteIsZero, 1=BlackIsZero, 2=RGB. Samples are never inverted or rendered. */ readonly photometric: 0 | 1 | 2;
  /** True when NewSubfileType marks a reduced image. */
  readonly reduced: boolean;
  /** Data layout. */
  readonly layout: "strips" | "tiles";
  /** Width of one strip or tile, in pixels. */
  readonly blockWidth: number;
  /** Height of one strip or tile, in pixels. */
  readonly blockHeight: number;
  /** Number of strips or tiles. */
  readonly blocks: number;
  /** Geo tags of the image. */
  readonly geo: GeotiffGeoType;
  /** Tags that the reader does not know. */
  readonly unknownTags: readonly number[];
}

/** Coordinates are stored pixel indexes; no reprojection, orientation change or resampling occurs. */
export interface GeotiffWindowType {
  /** Left column of the window. */
  readonly x: number;
  /** Top row of the window. */
  readonly y: number;
  /** Width of the window in pixels. */
  readonly width: number;
  /** Height of the window in pixels. */
  readonly height: number;
}

/** Exact planned work for the fixed row-span strategy; no I/O or ledger reservation occurs in plan(). */
export interface GeotiffPlanType extends FormatWorkType {
  /** Pixels that the read will return. */
  readonly pixels: number;
  /** Row spans that the read will copy. */
  readonly spans: number;
  /** Strips or tiles that the read will request. */
  readonly chunks: number;
}

/** Work a GeoTIFF read used, including tiles and strips. */
export interface GeotiffWorkType extends FormatWorkType {
  /** Images that were read. */
  readonly images: number;
  /** IFD entries that were read. */
  readonly entries: number;
  /** Strips or tiles that were read. */
  readonly chunks: number;
  /** Row spans that were copied. */
  readonly spans: number;
  /** Metadata bytes that were read. */
  readonly metadataBytes: number;
}

/** Owned row-major pixel-interleaved samples, all stored bands. No native checksum exists in this profile. */
export interface GeotiffReadType {
  /** The pixel values, row by row. */
  readonly values: GeotiffValuesType;
  /** Width of the window in pixels. */
  readonly width: number;
  /** Height of the window in pixels. */
  readonly height: number;
  /** Samples per pixel. */
  readonly samplesPerPixel: number;
  /** The format gives no checksum for these bytes. */
  readonly integrity: "not-provided";
  /** Work charged by this read. */
  readonly work: GeotiffWorkType;
}

/** Borrows the source without closing it. Main-chain inspection is not full TIFF/GeoTIFF/COG conformance. */
export interface Geotiff {
  /** Images in file order. */
  readonly images: readonly GeotiffImageType[];
  /** The reader did not check the Cloud Optimized GeoTIFF layout. */
  readonly cog: "not-evaluated";
  /** Work charged while opening. */
  readonly work: GeotiffWorkType;
  /**
   * Returns which tiles or strips a pixel window needs, without reading them.
   * @param image Image index in the file.
   * @param window The pixel window.
   */
  plan(image: number, window: GeotiffWindowType): GeotiffPlanType;
  /**
   * Reads and decodes the samples in a pixel window.
   * @param image Image index in the file.
   * @param window The pixel window.
   * @param options Limits and cancellation.
   */
  read(image: number, window: GeotiffWindowType, options?: GeotiffCallOptionsType): Promise<GeotiffReadType>;
  /** Exact physical strip or padded tile bytes, with inherited source provenance and cancellation authority. */
  source(image: number, block: number, options?: GeotiffCallOptionsType): ByteSource;
}
