/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** One physical directory record. Names remain literal components, including primary ;version suffixes. */
export interface IsoEntryType {
  readonly id: number;
  readonly parentId: number;
  readonly name: string;
  readonly kind: "file" | "directory";
  readonly recordOffset: number;
  readonly offset: number;
  readonly size: number;
  readonly hidden: boolean;
}

/** Observable compatibility deviation. All three positions are byte offsets within the image. */
export interface IsoParentMismatchType {
  readonly recordOffset: number;
  readonly declaredExtent: number;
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
  readonly signal?: AbortSignal;
}

/** Exact selected interval; the format supplies no payload checksum. */
export interface IsoReadOptionsType extends FormatLimitsType {
  readonly offset?: number;
  readonly length?: number;
  readonly signal?: AbortSignal;
}

/** Owned selected bytes and actual logical work, without authentication evidence. */
export interface IsoReadType {
  readonly bytes: Uint8Array;
  readonly integrity: "none";
  readonly work: FormatWorkType;
}

/** Limits shared by all reads from one nested member source. */
export interface IsoMemberOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** Immutable index of one selected namespace. Payload aliases keep distinct physical record identities. */
export interface IsoArchive {
  readonly namespace: "primary" | "joliet";
  readonly volumeBytes: number;
  /** Parent pointers never drive traversal. Each retained deviation reserves 24 output-accounting bytes. */
  readonly parents: {
    readonly policy: "validate" | "ignore-extent";
    readonly mismatches: readonly IsoParentMismatchType[];
  };
  readonly entries: readonly IsoEntryType[];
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
  read(id: number, options?: IsoReadOptionsType): Promise<IsoReadType>;
  /** Borrow a regular member extent. Names never become host paths or identity evidence. */
  member(id: number, options?: IsoMemberOptionsType): ByteSource;
}
