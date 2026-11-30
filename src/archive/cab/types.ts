/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** One literal CFFILE record. A CAB folder is a compression unit, not a pathname directory. */
export interface CabEntryType {
  /** Position of the entry in the file, from 0. It is unique in one opened file. */
  readonly id: number;
  /** File name from the CFFILE record. */
  readonly name: string;
  /** Uncompressed size of the file in bytes. */
  readonly size: number;
  /** Index of the folder that holds the file data. */
  readonly folderId: number;
  /** Logical uncompressed offset inside the folder. */
  readonly folderOffset: number;
  /** Raw DOS date/time and attributes; no locale or execution policy is inferred. */
  readonly date: number;
  /** Raw DOS time from the CFFILE record. */
  readonly time: number;
  /** Raw attribute bits from the CFFILE record. */
  readonly attributes: number;
}

/** One physical CFDATA unit. Checksums are optional parity checks, not authentication. */
export interface CabBlockType {
  /** Position of the data block in its folder, from 0. */
  readonly id: number;
  /** Index of the folder of the block. */
  readonly folderId: number;
  /** Uncompressed offset of the block in its folder. */
  readonly folderOffset: number;
  /** Absolute source payload offset, excluding the CFDATA header and reserved bytes. */
  readonly offset: number;
  /** Compressed size of the block in bytes. */
  readonly storedSize: number;
  /** Uncompressed size of the block in bytes. */
  readonly size: number;
  /** Zero explicitly means absent, even if a computed checksum would also be zero. */
  readonly checksum: number;
}

/** One CAB folder: a run of data blocks with one compression method. */
export interface CabFolderType {
  /** Position of the folder in the cabinet, from 0. */
  readonly id: number;
  /** Compression method of the folder. */
  readonly compression: "none" | "mszip" | "quantum" | "lzx";
  /** Original typeCompress, including algorithm parameters. */
  readonly compressionCode: number;
  /** Uncompressed size of the folder in bytes. */
  readonly size: number;
  /** Exact NONE or MSZIP compression with no CFDATA reserved area is readable. */
  readonly readable: boolean;
  /** Per-block opaque reserve length; checksum coverage is not assumed for nonzero lengths. */
  readonly blockReserveBytes: number;
  /** Data blocks of the folder, in order. */
  readonly blocks: readonly CabBlockType[];
}

/** Limits, cancellation and source details for opening a CAB archive. */
export interface CabOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Default 256; the on-disk count remains a 16-bit field. */
  readonly maxFolders?: number;
  /** Default 100,000. */
  readonly maxEntries?: number;
  /** Total CFDATA units across folders. Default 100,000. */
  readonly maxBlocks?: number;
  /** Maximum encoded filename including NUL. Default and profile maximum 256 bytes. */
  readonly maxNameBytes?: number;
  /** Retained/parsed structural bytes, including reserved areas. Default 1 MiB. */
  readonly maxMetadataBytes?: number;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
}

/**
 * Options for reading one CAB member: an optional byte range, limits and a signal. With `verify` (the default),
 * the reader checks every data block it needs, including earlier MSZIP blocks the range depends on.
 */
export interface CabReadOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Default true: verify complete required blocks, including MSZIP history prerequisites. */
  readonly verify?: boolean;
  /** Cumulative MSZIP DEFLATE blocks across this replay. Default 8192; implementation maximum 65536. */
  readonly maxDeflateBlocks?: number;
}

/** Each status names a physical required block, including MSZIP history outside the selected file/range. */
export interface CabBlockReadType {
  /** Position of the block in its folder. */
  readonly blockId: number;
  /** `covering` when the block holds requested bytes, `history` when the decoder needed it only for earlier data. */
  readonly role: "covering" | "history";
  /** Result of the CFDATA checksum: checked, absent in the file, or not yet checked. */
  readonly status: "checksum-verified" | "checksum-absent" | "pending";
}

/** The bytes of one CAB member and the work it took to read them. */
export interface CabReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** Raw DEFLATE blocks processed across the required MSZIP units; zero for NONE and empty reads. */
  readonly deflateBlocks: number;
  /** Verified only when every required block has a present, matching checksum; empty ranges have none. */
  readonly integrity: "block-checksum-verified" | "pending" | "none";
  /** Data blocks that the read decoded. */
  readonly blocks: readonly CabBlockReadType[];
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Immutable bounded metadata; the source stays borrowed and no host files are created. */
export interface CabArchive {
  /** Entries in the order of the file. */
  readonly entries: readonly CabEntryType[];
  /** Folders in cabinet order. */
  readonly folders: readonly CabFolderType[];
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /** Identity and stability of the byte source that the reader uses. */
  readonly source: {
    readonly identity?: string;
    readonly stability: "immutable" | "provider" | "caller" | "unverified";
  };
  /**
   * Reads entry `id` into memory, within the archive limits and `options`.
   * @param id Entry ID from the archive index.
   * @param options Limits and cancellation for this read.
   */
  read(id: number, options?: CabReadOptionsType): Promise<CabReadType>;
}
