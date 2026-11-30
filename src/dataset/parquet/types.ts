/**
 * Option, column, row-group and read types for the Parquet reader.
 *
 * @module
 */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Opening authority remains active for every later read. All caps are finite admission limits. */
export interface ParquetOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Default: 8 MiB of serialized footer bytes, admitted before its owned copy. */
  readonly maxFooterBytes?: number;
  /** Default: 64 KiB of lookahead per page header. Repeated lookahead counts as source work. */
  readonly maxPageHeaderBytes?: number;
  /** Default: 8 MiB for each selected, uncompressed page body. */
  readonly maxPageBytes?: number;
  /** Default: 1,024 flat leaf columns. Nested/repeated schemas are refused. */
  readonly maxColumns?: number;
  /** Default: 4,096 row groups in the footer. */
  readonly maxRowGroups?: number;
  /** Default: 1,048,576 Compact fields, collection elements and varint bytes per operation. */
  readonly maxCompactValues?: number;
  /** Default: 32 nested Compact structs/containers, including skipped unknown fields. */
  readonly maxDepth?: number;
  /** Default: 65,536 bytes per Compact binary/string field, including skipped fields. */
  readonly maxStringBytes?: number;
  /** Default: 8 MiB of retained strings and conservative index/page descriptor allowances. */
  readonly maxRetainedMetadataBytes?: number;
  /** Default: 65,536 page headers scanned across the selected column's intersecting row groups. */
  readonly maxPages?: number;
  /** Default: 1,048,576 rows returned by one read; this does not limit file row count. */
  readonly maxRows?: number;
  /** Default: false. An identity alone is not stable replay evidence. */
  readonly allowUnverifiedSource?: boolean;
}

/** Row ranges are zero-based; omitted length means the remaining rows, subject to output limits. */
export interface ParquetReadOptionsType extends FormatLimitsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Composes with the opening signal; it cannot revoke the opening owner's cancellation. */
  readonly signal?: AbortSignal;
}

/** Physical values, including identity signed INT32/INT64 annotations. Other logical conversions are refused. */
export interface ParquetColumnType {
  /** Column index in the schema. */
  readonly id: number;
  /** Column path, with `.` separators. */
  readonly name: string;
  /** Parquet physical type number. */
  readonly physical: number;
  /** True when the column can have nulls. */
  readonly optional: boolean;
  /** True when this reader can decode the column. */
  readonly readable: boolean;
  /** Why the reader cannot decode the column. */
  readonly reason?: string;
}

/** Footer row counts are validated against each other, not proof that unread pages contain those rows. */
export interface ParquetRowGroupType {
  /** Position of the row group, from 0. */
  readonly id: number;
  /** Byte offset of the row group in the file. */
  readonly offset: number;
  /** Number of rows in the row group. */
  readonly rows: number;
}

/** A CRC covers only this stored page body. Headers, footer and publisher identity are unauthenticated.
 * `not-read` means the body was not fully acquired or CRC checked; bounded
 * header lookahead can still fetch a prefix of that body's physical bytes.
 */
export interface ParquetPageEvidenceType {
  /** Index of the row group of the page. */
  readonly rowGroup: number;
  /** Physical byte offset of the page header. The body CRC excludes that header. */
  readonly offset: number;
  /** Number of rows in the page. */
  readonly rows: number;
  /** True when the page holds selected rows. */
  readonly selected: boolean;
  /** Result of the page CRC: checked, absent in the file, or not read. */
  readonly checksum: "crc32-verified" | "not-provided" | "not-read";
}

/** INT64 uses bigint; BOOLEAN uses 0/1 bytes. Null slots are zero and require the separate validity mask. */
export type ParquetValuesType = Uint8Array | Int32Array | BigInt64Array | Float32Array | Float64Array;

/** Owned output. IEEE values are preserved, without a NaN payload bit-identity guarantee. */
export interface ParquetReadType {
  /** The values that were read. */
  readonly values: ParquetValuesType;
  /** One byte per row. `1` marks a present value, `0` a null. */
  readonly validity: Uint8Array;
  /** Pages that the read used. */
  readonly pages: readonly ParquetPageEvidenceType[];
  /** Only the pages that the read used were checked. */
  readonly integrity: "selected-pages";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** No source ownership is transferred and no file paths, codecs, queries or mounts are opened. */
export interface ParquetDataset {
  /** Number of rows. */
  readonly rows: number;
  /** Columns of the file. */
  readonly columns: readonly ParquetColumnType[];
  /** Row groups of the file. */
  readonly rowGroups: readonly ParquetRowGroupType[];
  /** The file metadata has no checksum. */
  readonly integrity: "metadata-unverified";
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /**
   * Reads one column into typed arrays.
   * @param column Column index from the schema.
   * @param options Value range, limits and cancellation.
   */
  read(column: number, options?: ParquetReadOptionsType): Promise<ParquetReadType>;
}

/** Limits for one Parquet reader. Each limit has its own unit. */
export interface ParquetPolicyType {
  /** Largest file footer, in bytes. */
  footer: number;
  /** Largest page header, in bytes. */
  header: number;
  /** Largest page, in bytes. */
  page: number;
  /** Largest number of columns. */
  columns: number;
  /** Largest number of row groups. */
  groups: number;
  /** Largest number of Thrift compact protocol steps. */
  compact: number;
  /** Largest Thrift nesting depth. */
  depth: number;
  /** Largest string, in bytes. */
  string: number;
  /** Largest total of retained metadata, in bytes. */
  retained: number;
  /** Largest number of pages for one read. */
  pages: number;
  /** Largest number of rows for one read. */
  rows: number;
}
