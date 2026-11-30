/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** One literal CFFILE record. A CAB folder is a compression unit, not a pathname directory. */
export interface CabEntryType {
  readonly id: number;
  readonly name: string;
  readonly size: number;
  readonly folderId: number;
  /** Logical uncompressed offset inside the folder. */
  readonly folderOffset: number;
  /** Raw DOS date/time and attributes; no locale or execution policy is inferred. */
  readonly date: number;
  readonly time: number;
  readonly attributes: number;
}

/** One physical CFDATA unit. Checksums are optional parity checks, not authentication. */
export interface CabBlockType {
  readonly id: number;
  readonly folderId: number;
  readonly folderOffset: number;
  /** Absolute source payload offset, excluding the CFDATA header and reserved bytes. */
  readonly offset: number;
  readonly storedSize: number;
  readonly size: number;
  /** Zero explicitly means absent, even if a computed checksum would also be zero. */
  readonly checksum: number;
}

/** One CAB folder: a run of data blocks with one compression method. */
export interface CabFolderType {
  readonly id: number;
  readonly compression: "none" | "mszip" | "quantum" | "lzx";
  /** Original typeCompress, including algorithm parameters. */
  readonly compressionCode: number;
  readonly size: number;
  /** Exact NONE or MSZIP compression with no CFDATA reserved area is readable. */
  readonly readable: boolean;
  /** Per-block opaque reserve length; checksum coverage is not assumed for nonzero lengths. */
  readonly blockReserveBytes: number;
  readonly blocks: readonly CabBlockType[];
}

/** Limits, cancellation and source details for opening a CAB archive. */
export interface CabOpenOptionsType extends FormatLimitsType {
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
  readonly allowUnverifiedSource?: boolean;
}

/** Limits and cancellation for reading one CAB member. */
export interface CabReadOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly offset?: number;
  readonly length?: number;
  /** Default true: verify complete required blocks, including MSZIP history prerequisites. */
  readonly verify?: boolean;
  /** Cumulative MSZIP DEFLATE blocks across this replay. Default 8192; implementation maximum 65536. */
  readonly maxDeflateBlocks?: number;
}

/** Each status names a physical required block, including MSZIP history outside the selected file/range. */
export interface CabBlockReadType {
  readonly blockId: number;
  readonly role: "covering" | "history";
  readonly status: "checksum-verified" | "checksum-absent" | "pending";
}

/** The bytes of one CAB member and the work it took to read them. */
export interface CabReadType {
  readonly bytes: Uint8Array;
  /** Raw DEFLATE blocks processed across the required MSZIP units; zero for NONE and empty reads. */
  readonly deflateBlocks: number;
  /** Verified only when every required block has a present, matching checksum; empty ranges have none. */
  readonly integrity: "block-checksum-verified" | "pending" | "none";
  readonly blocks: readonly CabBlockReadType[];
  readonly work: FormatWorkType;
}

/** Immutable bounded metadata; the source stays borrowed and no host files are created. */
export interface CabArchive {
  readonly entries: readonly CabEntryType[];
  readonly folders: readonly CabFolderType[];
  readonly work: FormatWorkType;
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
