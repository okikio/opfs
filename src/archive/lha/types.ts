/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** One physical record. Names are inert archive metadata, never host paths or source identities. */
export interface LhaEntryType {
  readonly id: number;
  readonly level: 0 | 1 | 2;
  readonly method: string;
  /** ASCII by default. A caller-supplied decoder owns any other encoding interpretation. */
  readonly name: string;
  /** Each access returns an owned copy, including directory separator bytes before decoding. */
  readonly rawName: Uint8Array;
  readonly rawDirectory: Uint8Array;
  readonly kind: "file" | "directory" | "special";
  readonly readable: boolean;
  readonly headerOffset: number;
  readonly headerSize: number;
  readonly offset: number;
  readonly size: number;
  readonly storedSize: number;
  readonly crc16: number;
  /** Base-byte sum applies only to levels 0/1; common CRC covers the complete header. Neither authenticates it. */
  readonly headerIntegrity: "sum-verified" | "crc16-verified" | "sum-and-crc16-verified";
  readonly os?: number;
  readonly mode?: number;
  /** Bounded, uninterpreted advisory extension identifiers. Structural unknowns are refused. */
  readonly extensions: readonly number[];
}

/** Borrowed-source admission and retained index limits. Byte allowances persist across open and later reads. */
export interface LhaOpenOptionsType extends FormatLimitsType {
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
  readonly signal?: AbortSignal;
  readonly offset?: number;
  readonly length?: number;
  /** Default: true. A full selection always verifies the file CRC, even when this option is false. */
  readonly verify?: boolean;
}

/** CRC evidence covers payload bytes only; neither file CRC nor header checks authenticate an author. */
export interface LhaReadType {
  readonly bytes: Uint8Array;
  readonly integrity: "crc16-verified" | "pending";
  readonly work: FormatWorkType;
}

/** Limits and abort authority retained by a nested member source. */
export interface LhaMemberOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** Indexed physical members. The caller retains ownership of the source and any provider resources. */
export interface LhaArchive {
  readonly entries: readonly LhaEntryType[];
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
