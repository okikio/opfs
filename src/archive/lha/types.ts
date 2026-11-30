/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** One physical record. Names are inert archive metadata, never host paths or source identities. */
export interface LhaEntryType {
  /** Position of the entry in the file, from 0. It is unique in one opened file. */
  readonly id: number;
  /** Header level. */
  readonly level: 0 | 1 | 2;
  /** Compression method, such as `-lh5-`. */
  readonly method: string;
  /** ASCII by default. A caller-supplied decoder owns any other encoding interpretation. */
  readonly name: string;
  /** Each access returns an owned copy, including directory separator bytes before decoding. */
  readonly rawName: Uint8Array;
  /** Directory name bytes, as stored. */
  readonly rawDirectory: Uint8Array;
  /** Entry type. */
  readonly kind: "file" | "directory" | "special";
  /** True when this reader can decode the entry data. */
  readonly readable: boolean;
  /** Byte offset of the header in the archive. */
  readonly headerOffset: number;
  /** Size of the header in bytes. */
  readonly headerSize: number;
  /** Byte offset of the entry data in the archive. */
  readonly offset: number;
  /** Size of the original data in bytes. */
  readonly size: number;
  /** Size of the stored data in bytes. */
  readonly storedSize: number;
  /** CRC-16 of the original data, from the header. */
  readonly crc16: number;
  /** Base-byte sum applies only to levels 0/1; common CRC covers the complete header. Neither authenticates it. */
  readonly headerIntegrity: "sum-verified" | "crc16-verified" | "sum-and-crc16-verified";
  /** Host OS byte, when the header gives one. */
  readonly os?: number;
  /** Unix mode bits, when an extended header gives them. */
  readonly mode?: number;
  /** Bounded, uninterpreted advisory extension identifiers. Structural unknowns are refused. */
  readonly extensions: readonly number[];
}

/** Borrowed-source admission and retained index limits. Byte allowances persist across open and later reads. */
export interface LhaOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Default: 100,000 physical member records, including directories. */
  readonly maxEntries?: number;
  /** Default: 8 MiB of serialized headers retained/inspected across the index. */
  readonly maxHeaderBytes?: number;
  /** Default: 64 KiB for one complete header and its extension chain. */
  readonly maxEntryHeaderBytes?: number;
  /** Default: 1,024 extensions in one record. Chains must advance and terminate. */
  readonly maxExtensions?: number;
  /** Default: 4,096 raw name/directory bytes and UTF-8 bytes of the decoded name per record. */
  readonly maxNameBytes?: number;
  /** Receives owned raw bytes and their role. Default accepts ASCII only; separators remain inert. */
  readonly decodeName?: (bytes: Uint8Array, role: "name" | "directory") => string;
  /** Default: false. Source identity alone does not establish replay stability. */
  readonly allowUnverifiedSource?: boolean;
}

/** Selected owned output. Verification scans the entire stored member, including unselected suffixes. */
export interface LhaReadOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Default: true. A full selection always verifies the file CRC, even when this option is false. */
  readonly verify?: boolean;
}

/** CRC evidence covers payload bytes only; neither file CRC nor header checks authenticate an author. */
export interface LhaReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** `crc16-verified` when the read covered the whole entry and the CRC matched. `pending` for a partial read. */
  readonly integrity: "crc16-verified" | "pending";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Limits and abort authority retained by a nested member source. */
export interface LhaMemberOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Indexed physical members. The caller retains ownership of the source and any provider resources. */
export interface LhaArchive {
  /** Entries in the order of the file. */
  readonly entries: readonly LhaEntryType[];
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /**
   * Reads entry `id` into memory, within the archive limits and `options`.
   * @param id Entry ID from the archive index.
   * @param options Limits and cancellation for this read.
   */
  read(id: number, options?: LhaReadOptionsType): Promise<LhaReadType>;
  /** Exact stored bytes for nesting. Partial nested reads do not imply a whole-member CRC check. */
  member(id: number, options?: LhaMemberOptionsType): ByteSource;
}
