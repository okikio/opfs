/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** FITS storage types. All input values use big-endian byte order. */
export type FitsBitpixType = 8 | 16 | 32 | 64 | -32 | -64;

/** Raw values preserve the stored precision; physical values use Float64Array. */
export type FitsValuesType = Uint8Array | Int16Array | Int32Array | BigInt64Array | Float32Array | Float64Array;

/** One physical HDU. Axis 1 changes fastest; dimensions retain FITS order. */
export interface FitsHduType {
  readonly id: number;
  readonly kind: "primary" | "image";
  readonly bitpix: FitsBitpixType;
  readonly axes: readonly number[];
  readonly elements: number;
  readonly headerOffset: number;
  readonly headerBytes: number;
  readonly dataOffset: number;
  readonly dataBytes: number;
  readonly paddedDataBytes: number;
  readonly cards: readonly string[];
  readonly bscale: number;
  readonly bzero: number;
  readonly blank?: bigint;
  readonly unit?: string;
  readonly datasum?: number;
  readonly checksum?: string;
}

/** Limits are finite; opening byte/work policies also bound the lifetime of the returned reader. */
export interface FitsOpenOptionsType extends FormatLimitsType {
  readonly maxHdus?: number;
  readonly maxHeaderBytes?: number;
  readonly maxAxes?: number;
  readonly maxElements?: number;
  readonly allowUnverifiedSource?: boolean;
  readonly signal?: AbortSignal;
}

/** Offset/count are zero-based elements, not bytes or multidimensional coordinates. */
export interface FitsReadOptionsType extends FormatLimitsType {
  readonly offset?: number;
  readonly count?: number;
  readonly scale?: "raw" | "physical";
  readonly signal?: AbortSignal;
}

/** Mask 1 denotes a source BLANK or NaN, independently of scaling-induced IEEE results. */
export interface FitsReadType {
  readonly values: FitsValuesType;
  readonly undefinedMask: Uint8Array;
  readonly bitpix: FitsBitpixType;
  readonly scale: "raw" | "physical";
  readonly integrity: "pending" | "not-provided";
  readonly work: FormatWorkType;
}

/** Verification concerns one complete padded HDU at this operation, never publisher authentication. */
export interface FitsVerificationType {
  readonly datasum: "verified" | "not-provided";
  readonly checksum: "verified" | "not-provided";
  readonly work: FormatWorkType;
}

/** A borrowed stable byte source. No host mounting, extraction, global registry, or resource acquisition. */
export interface FitsDataset {
  readonly hdus: readonly FitsHduType[];
  readonly work: FormatWorkType;
  readonly source: {
    readonly identity?: string;
    readonly stability: "immutable" | "provider" | "caller" | "unverified";
  };
  /**
   * Reads values from the data unit of HDU `id`.
   * @param id HDU index, starting at 0 for the primary HDU.
   * @param options Value range, scaling and cancellation.
   */
  read(id: number, options?: FitsReadOptionsType): Promise<FitsReadType>;
  /**
   * Checks the `DATASUM` and `CHECKSUM` cards of HDU `id`.
   * @param id HDU index, starting at 0 for the primary HDU.
   * @param options Limits and cancellation.
   */
  verify(id: number, options?: FormatLimitsType & { readonly signal?: AbortSignal }): Promise<FitsVerificationType>;
}
