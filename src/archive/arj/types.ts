/** Public ARJ types. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** One physical file record. Names and comments are inert metadata, never host paths. */
export interface ArjEntryType {
  /** Position of the entry in the archive, from 0. */
  readonly id: number;
  /** Entry name, decoded as text. */
  readonly name: string;
  /** Entry comment, decoded as text. */
  readonly comment: string;
  /** Each access returns an independent owned copy of the original encoded field. */
  readonly rawName: Uint8Array;
  /** Entry comment bytes, as stored. */
  readonly rawComment: Uint8Array;
  /** Entry type. */
  readonly kind: "file" | "directory";
  /** ARJ compression method number. */
  readonly method: number;
  /** True when this reader can decode the entry data. */
  readonly readable: boolean;
  /** Byte offset of the local header in the archive. */
  readonly headerOffset: number;
  /** Size of the local header in bytes. */
  readonly headerSize: number;
  /** Byte offset of the entry data in the archive. */
  readonly offset: number;
  /** Size of the original data in bytes. */
  readonly size: number;
  /** Size of the stored data in bytes. */
  readonly storedSize: number;
  /** CRC-32 of the original data, from the header. */
  readonly crc32: number;
  /** The CRC-32 of the header was checked. */
  readonly headerIntegrity: "crc32-verified";
  /** Host OS number from the header. */
  readonly host: number;
  /** ARJ version that wrote the entry. */
  readonly version: number;
  /** Lowest ARJ version that can extract the entry. */
  readonly minimumVersion: number;
  /** Raw host-specific mode and timestamp integers; no UTC or POSIX interpretation is implied. */
  readonly mode: number;
  /** Modification time: the raw 32-bit MS-DOS date and time from the header. */
  readonly modified: number;
  /** Access time as a raw MS-DOS date and time, when the extended header gives one. */
  readonly accessed?: number;
  /** Creation time as a raw MS-DOS date and time, when the extended header gives one. */
  readonly created?: number;
  /** File flag byte retained with its file-header meaning, not the main-header meaning. */
  readonly flags: number;
}
/** Captured opening authority persists across later reads and nested member sources. */
export interface ArjOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Default: 100,000 physical member records, including directories. */
  readonly maxEntries?: number;
  /** Default: 8 MiB of total serialized headers inspected while opening. */
  readonly maxHeaderBytes?: number;
  /** Default: 65,535 bytes for one basic header body, excluding framing and CRC. */
  readonly maxEntryHeaderBytes?: number;
  /** Default: 4,096 raw bytes and decoded UTF-8 bytes per name or comment. */
  readonly maxNameBytes?: number;
  /** Default is strict ASCII. A different interpretation receives an owned copy. */
  readonly decodeName?: (bytes: Uint8Array, role: "name" | "comment") => string;
  /** Default: false. Source identity does not establish replay stability. */
  readonly allowUnverifiedSource?: boolean;
}
/** Verification scans all bytes of the selected member, including an unselected suffix. */
export interface ArjReadOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte of the entry to read. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the entry. */
  readonly length?: number;
  /** Default: true. A complete selection always verifies CRC32, even if false. */
  readonly verify?: boolean;
}
/** Member CRC32 covers payload bytes, not names, freshness, or publisher identity. */
export interface ArjReadType {
  /** The entry bytes. The caller owns them. */
  readonly bytes: Uint8Array;
  /** `crc32-verified` when the read covered the whole entry and the CRC matched. `pending` for a partial read. */
  readonly integrity: "crc32-verified" | "pending";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}
/** Additional lifetime limits and cancellation for a nested exact-range member source. */
export interface ArjMemberOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}
/** The archive borrows its original source; it acquires no closeable resources. */
export interface ArjArchive {
  /** Decoded main-header name and comment. They are inert metadata. */
  readonly name: string;
  /** Archive comment, decoded as text. */
  readonly comment: string;
  /** Entries in archive order. */
  readonly entries: readonly ArjEntryType[];
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /**
   * Reads entry `id` into memory, within the archive limits and `options`.
   * @param id Entry ID from the archive index.
   * @param options Limits and cancellation for this read.
   */
  read(id: number, options?: ArjReadOptionsType): Promise<ArjReadType>;
  /** Partial nested reads carry no whole-member CRC claim. Opening authority is retained. */
  member(id: number, options?: ArjMemberOptionsType): ByteSource;
}
