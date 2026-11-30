/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Classic external types; CDF-2 extends offsets, not these value types. */
export type NetcdfStorageType = "byte" | "char" | "short" | "int" | "float" | "double";

/** CHAR remains uninterpreted bytes, not an assumed UTF-8 string. */
export type NetcdfValuesType = Int8Array | Uint8Array | Int16Array | Int32Array | Float32Array | Float64Array;

/** Attribute values are immutable scalar numbers; CHAR values are unsigned bytes. */
export interface NetcdfAttributeType {
  /** Attribute name. */
  readonly name: string;
  /** Storage type of the values. */
  readonly type: NetcdfStorageType;
  /** Attribute values. */
  readonly values: readonly number[];
}

/** A zero encoded dimension is unlimited; length is this snapshot's finite record count. */
export interface NetcdfDimensionType {
  /** Dimension ID. */
  readonly id: number;
  /** Dimension name. */
  readonly name: string;
  /** Dimension length. For the unlimited dimension, the number of records. */
  readonly length: number;
  /** True for the unlimited (record) dimension. */
  readonly unlimited: boolean;
}

/** Variable shape is row-major: the last axis varies fastest. */
export interface NetcdfVariableType {
  /** Variable ID. */
  readonly id: number;
  /** Variable name. */
  readonly name: string;
  /** Storage type of the values. */
  readonly type: NetcdfStorageType;
  /** Dimension IDs of the variable. */
  readonly dimensions: readonly number[];
  /** Length of each dimension. */
  readonly shape: readonly number[];
  /** Number of elements. */
  readonly elements: number;
  /** Attributes of the variable. */
  readonly attributes: readonly NetcdfAttributeType[];
  /** Byte offset of the data in the file. */
  readonly offset: number;
  /** `vsize` from the header, in bytes. */
  readonly vsize: number;
  /** True when the variable uses the record dimension. */
  readonly record: boolean;
  /** Number of elements in one record. */
  readonly recordElements: number;
}

/** Index and selection limits supplement the byte/work ledger, which persists for the dataset lifetime. */
export interface NetcdfOpenOptionsType extends FormatLimitsType {
  /** Parsed header bytes, excluding bounded readahead. Default 8 MiB. */
  readonly maxHeaderBytes?: number;
  /** Number of declared dimensions retained. Default 4096. */
  readonly maxDimensions?: number;
  /** Number of declared variables retained. Default 4096. */
  readonly maxVariables?: number;
  /** Aggregate global and variable attribute count. Default 16384. */
  readonly maxAttributes?: number;
  /** Aggregate attribute scalar values retained as frozen numbers. Default 1,048,576. */
  readonly maxAttributeValues?: number;
  /** Dimension references per variable, including the unlimited axis. Default 32. */
  readonly maxRank?: number;
  /** Returned elements per read, independently of byte/output policies. Default 1,048,576. */
  readonly maxElements?: number;
  /** At most this many selected slabs/chunks may be planned before I/O. Default 4096. */
  readonly maxSegments?: number;
  /** Packed sentinel values admitted into an operation-owned Set. Default 4096. */
  readonly maxMissingValues?: number;
  /** Strict by default. Opt in only to observed sole BYTE/CHAR/SHORT vsize deviations. */
  readonly recordVsize?: "validate" | "allow-unpadded";
  /** Explicitly accept a source with no declared stable-snapshot contract. Default false. */
  readonly allowUnverifiedSource?: boolean;
  /** Opening owner cancellation remains active for all later reads. */
  readonly signal?: AbortSignal;
}

/** Flat element selection; missing-value interpretation is explicit and never replaces stored values. */
export interface NetcdfReadOptionsType extends FormatLimitsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of elements to read. Default: to the end of the data. */
  readonly count?: number;
  /** `raw` returns stored values, `physical` applies `scale_factor` and `add_offset`. */
  readonly scale?: "raw" | "physical";
  /** Which values to mark as missing: none, from the missing-value attributes, or from `_FillValue`. */
  readonly missing?: "none" | "attributes" | "fill";
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Mask concerns packed source values, not IEEE values introduced by physical scaling. */
export interface NetcdfReadType {
  /** The values that were read. */
  readonly values: NetcdfValuesType;
  /** One byte per value. `1` marks a missing value. */
  readonly undefinedMask: Uint8Array;
  /** Storage type of the values. */
  readonly type: NetcdfStorageType;
  /** Scale that the read applied. */
  readonly scale: "raw" | "physical";
  /** Missing-value rule that the read applied. */
  readonly missing: "none" | "attributes" | "fill";
  /** The format gives no checksum for these bytes. */
  readonly integrity: "not-provided";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Borrowed stable snapshot with no extraction or host resources. */
export interface NetcdfDataset {
  /** Format version: `1` for classic, `2` for 64-bit offset. */
  readonly version: 1 | 2;
  /** Number of records. */
  readonly records: number;
  /** Size of one record in bytes. */
  readonly recordStride: number;
  /** Size of the header in bytes. */
  readonly headerBytes: number;
  /** Rule for record variables whose `vsize` has no padding. */
  readonly recordVsize: "validate" | "allow-unpadded";
  /** Record variables whose `vsize` differs from the expected value. */
  readonly deviations: readonly {
    readonly id: number;
    readonly declaredVsize: number;
    readonly expectedVsize: number;
  }[];
  /** Dimensions of the file. */
  readonly dimensions: readonly NetcdfDimensionType[];
  /** Global attributes. */
  readonly attributes: readonly NetcdfAttributeType[];
  /** Variables of the file. */
  readonly variables: readonly NetcdfVariableType[];
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /**
   * Reads the values of variable `id`.
   * @param id Variable index from the header.
   * @param options Value range, scaling, missing-value policy and cancellation.
   */
  read(id: number, options?: NetcdfReadOptionsType): Promise<NetcdfReadType>;
}
