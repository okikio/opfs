/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** FITS storage types. All input values use big-endian byte order. */
export type FitsBitpixType = 8 | 16 | 32 | 64 | -32 | -64;

/** Raw values preserve the stored precision; physical values use Float64Array. */
export type FitsValuesType = Uint8Array | Int16Array | Int32Array | BigInt64Array | Float32Array | Float64Array;

/** One physical HDU. Axis 1 changes fastest; dimensions retain FITS order. */
export interface FitsHduType {
  /** Position of the HDU in the file, from 0. */
  readonly id: number;
  /** `primary` for the primary HDU, `image` for an IMAGE extension. */
  readonly kind: "primary" | "image";
  /** BITPIX value. */
  readonly bitpix: FitsBitpixType;
  /** Length of each axis, from NAXISn. */
  readonly axes: readonly number[];
  /** Number of data elements. */
  readonly elements: number;
  /** Byte offset of the header in the file. */
  readonly headerOffset: number;
  /** Size of the header in bytes. */
  readonly headerBytes: number;
  /** Byte offset of the data in the file. */
  readonly dataOffset: number;
  /** Size of the data in bytes, without padding. */
  readonly dataBytes: number;
  /** Size of the data in bytes, with padding to 2880 bytes. */
  readonly paddedDataBytes: number;
  /** Header cards, as 80-character text. */
  readonly cards: readonly string[];
  /** BSCALE value. Default `1`. */
  readonly bscale: number;
  /** BZERO value. Default `0`. */
  readonly bzero: number;
  /** BLANK value, when the header gives one. */
  readonly blank?: bigint;
  /** BUNIT value, when the header gives one. */
  readonly unit?: string;
  /** DATASUM value, when the header gives one. */
  readonly datasum?: number;
  /** CHECKSUM value, when the header gives one. */
  readonly checksum?: string;
}

/** Limits are finite; opening byte/work policies also bound the lifetime of the returned reader. */
export interface FitsOpenOptionsType extends FormatLimitsType {
  /** Largest number of HDUs. */
  readonly maxHdus?: number;
  /** Largest header, in bytes. */
  readonly maxHeaderBytes?: number;
  /** Largest number of axes. */
  readonly maxAxes?: number;
  /** Largest number of data elements of one HDU. */
  readonly maxElements?: number;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Offset/count are zero-based elements, not bytes or multidimensional coordinates. */
export interface FitsReadOptionsType extends FormatLimitsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of elements to read. Default: to the end of the data. */
  readonly count?: number;
  /** `raw` returns stored values, `physical` applies BSCALE and BZERO. */
  readonly scale?: "raw" | "physical";
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Mask 1 denotes a source BLANK or NaN, independently of scaling-induced IEEE results. */
export interface FitsReadType {
  /** The values that were read. */
  readonly values: FitsValuesType;
  /** One byte per value. `1` marks a BLANK or NaN value. */
  readonly undefinedMask: Uint8Array;
  /** BITPIX of the data. */
  readonly bitpix: FitsBitpixType;
  /** Scale that the read applied. */
  readonly scale: "raw" | "physical";
  /** `pending` when a DATASUM exists but the read did not check it, `not-provided` when there is none. */
  readonly integrity: "pending" | "not-provided";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Verification concerns one complete padded HDU at this operation, never publisher authentication. */
export interface FitsVerificationType {
  /** Result of the DATASUM check. */
  readonly datasum: "verified" | "not-provided";
  /** Result of the CHECKSUM check. */
  readonly checksum: "verified" | "not-provided";
  /** Work charged while opening. */
  readonly work: FormatWorkType;
}

/** A borrowed stable byte source. No host mounting, extraction, global registry, or resource acquisition. */
export interface FitsDataset {
  /** HDUs in file order. */
  readonly hdus: readonly FitsHduType[];
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /** Identity and stability of the byte source that the reader uses. */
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
