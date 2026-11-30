/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Classic external types; CDF-2 extends offsets, not these value types. */
export type NetcdfStorageType = "byte" | "char" | "short" | "int" | "float" | "double";

/** CHAR remains uninterpreted bytes, not an assumed UTF-8 string. */
export type NetcdfValuesType = Int8Array | Uint8Array | Int16Array | Int32Array | Float32Array | Float64Array;

/** Attribute values are immutable scalar numbers; CHAR values are unsigned bytes. */
export interface NetcdfAttributeType {
  readonly name: string;
  readonly type: NetcdfStorageType;
  readonly values: readonly number[];
}

/** A zero encoded dimension is unlimited; length is this snapshot's finite record count. */
export interface NetcdfDimensionType {
  readonly id: number;
  readonly name: string;
  readonly length: number;
  readonly unlimited: boolean;
}

/** Variable shape is row-major: the last axis varies fastest. */
export interface NetcdfVariableType {
  readonly id: number;
  readonly name: string;
  readonly type: NetcdfStorageType;
  readonly dimensions: readonly number[];
  readonly shape: readonly number[];
  readonly elements: number;
  readonly attributes: readonly NetcdfAttributeType[];
  readonly offset: number;
  readonly vsize: number;
  readonly record: boolean;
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
  readonly offset?: number;
  readonly count?: number;
  readonly scale?: "raw" | "physical";
  readonly missing?: "none" | "attributes" | "fill";
  readonly signal?: AbortSignal;
}

/** Mask concerns packed source values, not IEEE values introduced by physical scaling. */
export interface NetcdfReadType {
  readonly values: NetcdfValuesType;
  readonly undefinedMask: Uint8Array;
  readonly type: NetcdfStorageType;
  readonly scale: "raw" | "physical";
  readonly missing: "none" | "attributes" | "fill";
  readonly integrity: "not-provided";
  readonly work: FormatWorkType;
}

/** Borrowed stable snapshot with no extraction or host resources. */
export interface NetcdfDataset {
  readonly version: 1 | 2;
  readonly records: number;
  readonly recordStride: number;
  readonly headerBytes: number;
  readonly recordVsize: "validate" | "allow-unpadded";
  readonly deviations: readonly {
    readonly id: number;
    readonly declaredVsize: number;
    readonly expectedVsize: number;
  }[];
  readonly dimensions: readonly NetcdfDimensionType[];
  readonly attributes: readonly NetcdfAttributeType[];
  readonly variables: readonly NetcdfVariableType[];
  readonly work: FormatWorkType;
  /**
   * Reads the values of variable `id`.
   * @param id Variable index from the header.
   * @param options Value range, scaling, missing-value policy and cancellation.
   */
  read(id: number, options?: NetcdfReadOptionsType): Promise<NetcdfReadType>;
}
