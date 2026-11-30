/**
 * Option, column, stripe and read types for the ORC reader.
 *
 * @module
 */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Opening limits remain aggregate authority for all later reads; no source ownership transfers. */
export interface OrcOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Default: 8 MiB of owned serialized file footer bytes. */
  readonly maxFooterBytes?: number;
  /** Default: 1 MiB of owned serialized footer per selected stripe. */
  readonly maxStripeFooterBytes?: number;
  /** Default: 16 MiB total PRESENT/DATA bytes acquired by one selected read. */
  readonly maxSelectedStreamBytes?: number;
  /** Default: 4,096 file stripe descriptors. This is independent of request limits. */
  readonly maxStripes?: number;
  /** Default: 1,024 flat leaf columns. Nested schemas refuse opening. */
  readonly maxColumns?: number;
  /** Default: 8 MiB of conservative retained metadata allowances per operation, not an exact heap cap. */
  readonly maxRetainedMetadataBytes?: number;
  /** Default: 32 nested interpreted Protobuf messages. Unknown binary fields are skipped as opaque bytes. */
  readonly maxDepth?: number;
  /** Default: 65,536 stream descriptors scanned across selected stripes per read. */
  readonly maxStreams?: number;
  /** Default: 65,536 bytes per metadata string, including uninterpreted known text. */
  readonly maxStringBytes?: number;
  /** Default: 1,048,576 returned rows per read; file and decoded stripe row counts can be larger. */
  readonly maxRows?: number;
  /** Default: 8,388,608 wire fields/varint bytes and expanded RLE/row steps per operation. */
  readonly maxSteps?: number;
  /** Default: false. An identity alone is not stable replay evidence. */
  readonly allowUnverifiedSource?: boolean;
}

/** Row ranges are zero-based. The opening signal always remains authoritative. */
export interface OrcReadOptionsType extends FormatLimitsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Schema eligibility only; a selected stripe can still refuse an unsupported encoding or stream role. */
export interface OrcColumnType {
  /** Column ID in the type list. */
  readonly id: number;
  /** Column name. */
  readonly name: string;
  /** Original ORC Type.Kind number. */
  readonly kind: number;
  /** True when this reader can decode the column. */
  readonly supported: boolean;
  /** Why the reader cannot decode the column. */
  readonly reason?: string;
}

/** Declared geometry checked against source bounds; unread column bodies are not validated. */
export interface OrcStripeType {
  /** Position of the stripe, from 0. */
  readonly id: number;
  /** Physical source offset, unlike rowOffset. */
  readonly offset: number;
  /** Row number of the first row of the stripe. */
  readonly rowOffset: number;
  /** Number of rows in the stripe. */
  readonly rows: number;
  /** Size of the index streams in bytes. */
  readonly indexBytes: number;
  /** Size of the data streams in bytes. */
  readonly dataBytes: number;
  /** Size of the stripe footer in bytes. */
  readonly footerBytes: number;
}

/** LONG is exact bigint; BOOLEAN is 0/1. Null slots are zero and require the separate mask. */
export type OrcValuesType =
  | Uint8Array
  | Int8Array
  | Int16Array
  | Int32Array
  | BigInt64Array
  | Float32Array
  | Float64Array;

/** The selected column's complete streams were decoded, without a checksum or authentication claim. */
export interface OrcStripeReadType {
  /** Position of the stripe. */
  readonly id: number;
  /** Number of rows in the stripe. */
  readonly rows: number;
  /** Rows of the stripe that the read returned. */
  readonly selectedRows: number;
  /** Stored bytes that the read used. */
  readonly storedBytes: number;
  /** Column encoding of the stripe. */
  readonly encoding: "DIRECT";
}

/** Owned selected output; IEEE semantics are preserved without NaN payload bit-identity guarantees. */
export interface OrcReadType {
  /** The values that were read. */
  readonly values: OrcValuesType;
  /** One byte per row. `1` marks a present value, `0` a null. */
  readonly validity: Uint8Array;
  /** Stripes that the read used. */
  readonly stripes: readonly OrcStripeReadType[];
  /** These bytes have no checksum or authentication. */
  readonly integrity: "none";
  /** The read covers the selected column in the selected stripes. */
  readonly scope: "selected-column-stripes";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Borrowed range reader. No query engine, mount, worker or disposal operation is created. */
export interface OrcDataset {
  /** Number of rows. */
  readonly rows: number;
  /** Columns of the file. */
  readonly columns: readonly OrcColumnType[];
  /** Stripes of the file. */
  readonly stripes: readonly OrcStripeType[];
  /** ORC format version. */
  readonly formatVersion: "0.11" | "0.12";
  /** Prose specification and official C++ writer use these two exact conventions. Geometry is checked independently. */
  readonly contentLengthBasis: "body" | "header-and-body";
  /** These bytes have no checksum or authentication. */
  readonly integrity: "none";
  /** Frozen work from opening only, not later lifetime counters. */
  readonly work: FormatWorkType;
  /**
   * Reads one column into typed arrays.
   * @param columnId Column ID from the file's type list.
   * @param options Value range, limits and cancellation.
   */
  read(columnId: number, options?: OrcReadOptionsType): Promise<OrcReadType>;
}

/** Limits for one ORC reader. Each limit has its own unit. */
export interface OrcPolicyType {
  /** Largest file footer, in bytes. */
  footer: number;
  /** Largest stripe footer, in bytes. */
  stripeFooter: number;
  /** Largest total of selected stream bytes for one read. */
  input: number;
  /** Largest number of stripes. */
  stripes: number;
  /** Largest number of columns. */
  columns: number;
  /** Largest total of retained metadata, in bytes. */
  retained: number;
  /** Largest protobuf nesting depth. */
  depth: number;
  /** Largest number of streams for one read. */
  streams: number;
  /** Largest string, in bytes. */
  string: number;
  /** Largest number of rows for one read. */
  rows: number;
  /** Largest number of parser and row steps. */
  steps: number;
}
