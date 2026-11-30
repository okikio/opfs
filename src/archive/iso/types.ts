/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** One physical directory record. Names remain literal components, including primary ;version suffixes. */
export interface IsoEntryType {
  /** Position of the entry in the file, from 0. It is unique in one opened file. */
  readonly id: number;
  /** ID of the parent directory entry. */
  readonly parentId: number;
  /** File name from the directory record, after version suffix and Joliet decoding. */
  readonly name: string;
  /** Entry type. */
  readonly kind: "file" | "directory";
  /** Byte offset of the directory record in the image. */
  readonly recordOffset: number;
  /** Byte offset of the file data in the image. */
  readonly offset: number;
  /** Size of the file data in bytes. */
  readonly size: number;
  /** True when the hidden flag of the directory record is set. */
  readonly hidden: boolean;
}

/** Observable compatibility deviation. All three positions are byte offsets within the image. */
export interface IsoParentMismatchType {
  /** Byte offset of the `..` record in the image. */
  readonly recordOffset: number;
  /** Extent that the `..` record gives. */
  readonly declaredExtent: number;
  /** Extent of the parent directory that the reader expected. */
  readonly expectedExtent: number;
}

/** Finite index bounds, independent of file payload sizes. Directory extents are admitted before queuing. */
export interface IsoOpenOptionsType extends FormatLimitsType {
  /** Default primary. Joliet selects exactly one recognized supplementary tree. Rock Ridge is unsupported. */
  readonly namespace?: "primary" | "joliet" | "rock-ridge";
  /** Default validate. Joliet-only compatibility skips parent extent equality, never framing, range, or size checks. */
  readonly jolietParent?: "validate" | "ignore-extent";
  /** Default 64 descriptors, including the terminator. */
  readonly maxDescriptors?: number;
  /** Default 100,000 ordinary records, excluding self/parent records. */
  readonly maxEntries?: number;
  /** Root depth is zero; default 64. */
  readonly maxDepth?: number;
  /** Sum of queued directory extent sizes, including root. Default 8 MiB. */
  readonly maxDirectoryBytes?: number;
  /** UTF-8 bytes retained in all entry names. Default 1 MiB. */
  readonly maxNamesBytes?: number;
  /** Default false. An identity does not establish source stability. */
  readonly allowUnverifiedSource?: boolean;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Exact selected interval; the format supplies no payload checksum. */
export interface IsoReadOptionsType extends FormatLimitsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Owned selected bytes and actual logical work, without authentication evidence. */
export interface IsoReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** These bytes have no checksum or authentication. */
  readonly integrity: "none";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Limits shared by all reads from one nested member source. */
export interface IsoMemberOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Immutable index of one selected namespace. Payload aliases keep distinct physical record identities. */
export interface IsoArchive {
  /** Directory tree that the reader used: the primary volume or Joliet. */
  readonly namespace: "primary" | "joliet";
  /** Size of the volume in bytes. */
  readonly volumeBytes: number;
  /** Parent pointers never drive traversal. Each retained deviation reserves 24 output-accounting bytes. */
  readonly parents: {
    readonly policy: "validate" | "ignore-extent";
    readonly mismatches: readonly IsoParentMismatchType[];
  };
  /** Entries in the order of the file. */
  readonly entries: readonly IsoEntryType[];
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
  read(id: number, options?: IsoReadOptionsType): Promise<IsoReadType>;
  /** Borrow a regular member extent. Names never become host paths or identity evidence. */
  member(id: number, options?: IsoMemberOptionsType): ByteSource;
}
