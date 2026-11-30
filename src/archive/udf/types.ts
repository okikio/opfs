/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** One recorded physical interval in the file's logical byte order. */
export interface UdfExtentType {
  readonly offset: number;
  readonly length: number;
}

/** One physical file identifier; file aliases retain separate IDs and the shared ICB address. */
export interface UdfEntryType {
  readonly id: number;
  readonly parentId: number;
  readonly name: string;
  readonly kind: "file" | "directory";
  readonly recordOffset: number;
  readonly icb: number;
  readonly size: number;
  readonly hidden: boolean;
  readonly allocation: "short" | "long";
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
  readonly allowUnverifiedSource?: boolean;
  readonly signal?: AbortSignal;
}

/** Exact selected interval; UDF descriptor CRCs supply no dedicated payload checksum. */
export interface UdfReadOptionsType extends FormatLimitsType {
  readonly offset?: number;
  readonly length?: number;
  readonly signal?: AbortSignal;
}

/** Owned selected bytes with actual work and no authentication claim. */
export interface UdfReadType {
  readonly bytes: Uint8Array;
  readonly integrity: "none";
  readonly work: FormatWorkType;
}

/** Persistent additional limits across all reads through one borrowed member source. */
export interface UdfMemberOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** Strict single-volume 2048-byte-sector UDF 1.02 read-only image profile. */
export interface UdfArchive {
  readonly revision: "1.02";
  readonly partition: { readonly number: number; readonly offset: number; readonly length: number };
  readonly entries: readonly UdfEntryType[];
  readonly metadata: "descriptor-crc16-verified";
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
  read(id: number, options?: UdfReadOptionsType): Promise<UdfReadType>;
  /**
   * Returns a byte source over member `id`. Nothing is read until you read the source.
   * @param id Member ID from the index.
   * @param options Limits and cancellation for reads through the source.
   */
  member(id: number, options?: UdfMemberOptionsType): ByteSource;
}
