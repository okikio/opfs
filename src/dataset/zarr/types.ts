/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Stability covers the whole namespace: object contents AND missing/present keys.
 * Object sources remain borrowed. An immutable per-object ETag is insufficient. */
export interface ZarrStore {
  /** Whole-namespace lifetime promise, including absent keys; no live bucket inference. */
  readonly stability: "immutable" | "caller";
  /** Resolves one logical key; undefined means absent. Sources remain borrowed. */
  open(key: string, options?: { readonly signal?: AbortSignal }): Promise<ByteSource | undefined>;
}

/** Separate aggregate authority for object lookups, including absent keys. */
export interface ZarrObjectLedger {
  /**
   * Charges `count` object lookups to the ledger. Throws when the limit is reached.
   * @param count Number of lookups.
   */
  reserve(count: number): void;
  /** Returns the number of lookups charged so far. */
  inspect(): number;
}

/** Successful operation byte work plus store lookups, which may have no byte source. */
export interface ZarrWorkType extends FormatWorkType {
  /** Store objects that were read. */
  readonly objects: number;
}

/** Raw numeric storage values; boolean values are normalized Uint8Array 0 or 1. */
export type ZarrValuesType =
  | Uint8Array
  | Int8Array
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array
  | BigInt64Array
  | BigUint64Array
  | Float32Array
  | Float64Array;

/** Finite selection policy; opening owners remain authorities for later reads. */
export interface ZarrLimitsType extends FormatLimitsType {
  /** Store lookups per operation, including missing keys. Default 4096. */
  readonly maxObjects?: number;
  /** Optional cross-reader lookup authority, separate from byte ledgers. */
  readonly objectLedger?: ZarrObjectLedger;
  /** Composes with the opening signal; neither authority can be replaced by a read. */
  readonly signal?: AbortSignal;
}

/** Uncompressed v2 profile only; compressed/filter/type extensions require another profile. */
export interface ZarrOpenOptionsType extends ZarrLimitsType {
  /** Logical ASCII array path. Normalized by the v2 rules; dot segments refuse. Default root. */
  readonly path?: string;
  /** Complete .zarray bytes. Default 1 MiB, admitted before materialization. */
  readonly maxMetadataBytes?: number;
  /** Number of array axes. Default 32. */
  readonly maxRank?: number;
  /** Maximum declared raw bytes per full chunk, even for a small read. Default 64 MiB. */
  readonly maxChunkBytes?: number;
  /** Returned elements per read. Default 1,048,576. */
  readonly maxElements?: number;
  /** Unique chunk keys per read, including missing keys. Default 4096. */
  readonly maxChunks?: number;
  /** Exact byte-range segments retained per read. Default 4096. */
  readonly maxSegments?: number;
  /** Axis-coordinate decisions per read, checked before planning. Default 16,777,216. */
  readonly maxPlanSteps?: number;
}

/** Flat zero-based selection in C logical order, independently of stored C/F order. */
export interface ZarrReadOptionsType extends ZarrLimitsType {
  /** First flat C-order element, default zero. This is not a byte offset. */
  readonly offset?: number;
  /** Number of elements, default remaining elements; zero still observes cancellation. */
  readonly count?: number;
}

/** fillMask 1 means synthesized from an absent chunk, not a semantic missing-value claim. */
export interface ZarrReadType {
  /** The values that were read. */
  readonly values: ZarrValuesType;
  /** One byte per value. `1` marks a value from the fill value, not from a chunk. */
  readonly fillMask: Uint8Array;
  /** The format gives no checksum for these bytes. */
  readonly integrity: "not-provided";
  /** Work charged by this read. */
  readonly work: ZarrWorkType;
}

/** One array, no group traversal, metadata consolidation, publication or extraction. */
export interface ZarrArray {
  /** Path of the array in the store. */
  readonly path: string;
  /** Length of each dimension. */
  readonly shape: readonly number[];
  /** Chunk length of each dimension. */
  readonly chunks: readonly number[];
  /** Data type, as written in `.zarray`. */
  readonly dtype: string;
  /** Memory layout of a chunk: `C` (row-major) or `F` (column-major). */
  readonly order: "C" | "F";
  /** Separator of chunk key parts. */
  readonly separator: "." | "/";
  /** Number of elements. */
  readonly elements: number;
  /** Size of one chunk in bytes. */
  readonly chunkBytes: number;
  /** Fill value, or `null` when there is none. */
  readonly fillValue: number | bigint | null;
  /** Work charged while opening. */
  readonly work: ZarrWorkType;
  /**
   * Reads the array, or a run of its elements, into a typed array.
   * @param options Element range.
   */
  read(options?: ZarrReadOptionsType): Promise<ZarrReadType>;
}
