/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Opening limits remain lifetime owners through selected reads and derived block sources. */
export interface GeotiffCallOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** Local policy ceilings are separate from classic TIFF's unsigned 32-bit fields. */
export interface GeotiffOpenOptionsType extends GeotiffCallOptionsType {
  readonly profile: "classic-geotiff-raw";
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
  readonly id: number;
  readonly location: number;
  readonly count: number;
  readonly offset: number;
  readonly values: readonly number[] | string;
}

/** Raw geospatial authority, not resolved CRS or transformed world bounds. */
export interface GeotiffGeoType {
  readonly scope: "unresolved-declarations" | "absent-reduced-image";
  readonly revision?: 0 | 1;
  readonly keys: readonly GeotiffKeyType[];
  readonly pixelScale: readonly number[];
  readonly tiepoints: readonly number[];
  readonly transformation: readonly number[];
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
  readonly id: number;
  readonly ifdOffset: number;
  readonly width: number;
  readonly height: number;
  readonly samplesPerPixel: 1 | 3;
  readonly sample: GeotiffSampleType;
  /** 0=WhiteIsZero, 1=BlackIsZero, 2=RGB. Samples are never inverted or rendered. */ readonly photometric: 0 | 1 | 2;
  readonly reduced: boolean;
  readonly layout: "strips" | "tiles";
  readonly blockWidth: number;
  readonly blockHeight: number;
  readonly blocks: number;
  readonly geo: GeotiffGeoType;
  readonly unknownTags: readonly number[];
}

/** Coordinates are stored pixel indexes; no reprojection, orientation change or resampling occurs. */
export interface GeotiffWindowType {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Exact planned work for the fixed row-span strategy; no I/O or ledger reservation occurs in plan(). */
export interface GeotiffPlanType extends FormatWorkType {
  readonly pixels: number;
  readonly spans: number;
  readonly chunks: number;
}

/** Work a GeoTIFF read used, including tiles and strips. */
export interface GeotiffWorkType extends FormatWorkType {
  readonly images: number;
  readonly entries: number;
  readonly chunks: number;
  readonly spans: number;
  readonly metadataBytes: number;
}

/** Owned row-major pixel-interleaved samples, all stored bands. No native checksum exists in this profile. */
export interface GeotiffReadType {
  readonly values: GeotiffValuesType;
  readonly width: number;
  readonly height: number;
  readonly samplesPerPixel: number;
  readonly integrity: "not-provided";
  readonly work: GeotiffWorkType;
}

/** Borrows the source without closing it. Main-chain inspection is not full TIFF/GeoTIFF/COG conformance. */
export interface Geotiff {
  readonly images: readonly GeotiffImageType[];
  readonly cog: "not-evaluated";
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
