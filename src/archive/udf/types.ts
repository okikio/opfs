/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** One recorded physical interval in the file's logical byte order. */
export interface UdfExtentType {
  /** Byte offset of the extent in the image. */
  readonly offset: number;
  /** Length of the extent in bytes. */
  readonly length: number;
}

/** One physical file identifier; file aliases retain separate IDs and the shared ICB address. */
export interface UdfEntryType {
  /** Position of the entry in the file, from 0. It is unique in one opened file. */
  readonly id: number;
  /** ID of the parent directory entry. */
  readonly parentId: number;
  /** File name from the file identifier descriptor. */
  readonly name: string;
  /** Entry type. */
  readonly kind: "file" | "directory";
  /** Byte offset of the file identifier descriptor in the image. */
  readonly recordOffset: number;
  /** Logical block number of the ICB (the file entry) in the partition. */
  readonly icb: number;
  /** Size of the file data in bytes. */
  readonly size: number;
  /** True when the hidden characteristic of the file identifier is set. */
  readonly hidden: boolean;
  /** Allocation descriptor form of the file entry: short or long. */
  readonly allocation: "short" | "long";
  /** Data extents of the file, in order. */
  readonly extents: readonly UdfExtentType[];
}

/** Index bounds are independent of payload size. All counts include refused/deleted records already examined. */
export interface UdfOpenOptionsType extends FormatLimitsType {
  /** Volume/integrity descriptors, including recognition records. Default 256. */
  readonly maxDescriptors?: number;
  /** All directory identifiers, including parent and deleted identifiers. Default 100,000. */
  readonly maxEntries?: number;
  /** Root depth zero. Default 64. */
  readonly maxDepth?: number;
  /** Aggregate directory bytes admitted before queuing. Default 8 MiB. */
  readonly maxDirectoryBytes?: number;
  /** Aggregate retained UTF-8 name bytes. Default 1 MiB. */
  readonly maxNamesBytes?: number;
  /** Recorded extents in unique ICBs, admitted before materialization. Default 100,000. */
  readonly maxExtents?: number;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Exact selected interval; UDF descriptor CRCs supply no dedicated payload checksum. */
export interface UdfReadOptionsType extends FormatLimitsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Owned selected bytes with actual work and no authentication claim. */
export interface UdfReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** These bytes have no checksum or authentication. */
  readonly integrity: "none";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Persistent additional limits across all reads through one borrowed member source. */
export interface UdfMemberOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Strict single-volume 2048-byte-sector UDF 1.02 read-only image profile. */
export interface UdfArchive {
  /** UDF revision that the reader supports. */
  readonly revision: "1.02";
  /** The partition: its number, and its byte offset and length in the image. */
  readonly partition: { readonly number: number; readonly offset: number; readonly length: number };
  /** Entries in the order of the file. */
  readonly entries: readonly UdfEntryType[];
  /** The tag CRC-16 of each descriptor was checked. */
  readonly metadata: "descriptor-crc16-verified";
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
  read(id: number, options?: UdfReadOptionsType): Promise<UdfReadType>;
  /**
   * Returns a byte source over member `id`. Nothing is read until you read the source.
   * @param id Member ID from the index.
   * @param options Limits and cancellation for reads through the source.
   */
  member(id: number, options?: UdfMemberOptionsType): ByteSource;
}
