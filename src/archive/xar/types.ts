/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Checksums are consistency evidence, never proof of a trusted signer. */
export type XarChecksumStatusType = "verified" | "pending" | "not-provided";

/** Heap-relative stored extent. Unknown codecs and EA bytes remain inert metadata. */
export interface XarExtentType {
  /** Byte offset of the data in the heap. */
  readonly offset: number;
  /** Stored size of the data in bytes. */
  readonly length: number;
  /** Extracted size of the data in bytes. */
  readonly size: number;
  /** Encoding of the stored data, such as `application/octet-stream` or `application/x-gzip`. */
  readonly encoding: string;
}

/** A physical ordinal is independent of the archive's declared ID. Links are never followed. */
export interface XarEntryType {
  /** Position of the entry in the file, from 0. It is unique in one opened file. */
  readonly id: number;
  /** File ID from the table of contents. */
  readonly fileId: string;
  /** Path of the entry, with `/` separators. */
  readonly path: string;
  /** Entry type from the table of contents. */
  readonly type: string;
  /** Effective file body extent, including the original's extent for a hardlink alias. */
  readonly data?: XarExtentType;
  /** Checksums of the stored and the extracted data, when the table gives them. */
  readonly checksums?: { readonly archived?: XarChecksumType; readonly extracted?: XarChecksumType };
  /** Extended attributes and the location of each value. */
  readonly attributes: readonly {
    readonly name: string;
    readonly extent: XarExtentType;
    readonly checksums?: XarEntryType["checksums"];
  }[];
}

/** Finite TOC admission happens before native decode or XML tree construction. */
export interface XarOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
  /** Default true. Header/TOC checksum agreement is required even when false. */
  readonly verifyToc?: boolean;
  /** Caller-supplied whole-buffer digest capability. No global crypto capability is discovered. */
  readonly subtle?: SubtleCrypto;
  /** Default 1 MiB each, hard8 MiB each. */
  readonly maxTocBytes?: number;
  /** Largest compressed table of contents to read, in bytes. */
  readonly maxXmlBytes?: number;
  /** Default 10000; includes directories and links. */
  readonly maxEntries?: number;
  /** Default 20000 '<' tokens, hard 30000, bounding elements and XML markup before parsing. */
  readonly maxXmlTokens?: number;
  /** Retained index estimate: UTF8 TOC/path bytes +256 per entry +128 per EA. Default 4 MiB. */
  readonly maxMetadataBytes?: number;
  /** Default 4096 UTF8 bytes per complete logical path; no path normalization. */
  readonly maxPathBytes?: number;
  /** Default 1 MiB, hard 16 MiB. Bounds each whole checksum input before allocation. */
  readonly maxVerifyBytes?: number;
  /** Default 16 MiB, hard 64 MiB; bounds complete decoded selected members. */
  readonly maxMemberBytes?: number;
}

/** Stored unverified ranges are selective; compressed reads decode the complete selected member. */
export interface XarReadOptionsType extends FormatLimitsType {
  /** Read these opaque attribute bytes instead of the regular file body. */
  readonly attribute?: string;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Default true: verify all provided supported member digests over complete byte sequences. */
  readonly verify?: boolean;
}

/** Exact decoded range in an already opened archive. */
export interface XarBatchSelectionType {
  /** Name of an extended attribute to read in place of the main payload. */
  readonly attribute?: string;
  /** Stable numeric ID of the member in the opened archive. */
  readonly id: number;
  /** Zero-based byte offset in the decoded member or stream. */
  readonly offset: number;
  /** Number of decoded bytes to return after the offset. */
  readonly length: number;
}

/** Work limits and checksum policy for a batch. */
export type XarBatchOptionsType = Omit<XarReadOptionsType, "offset" | "length" | "attribute">;

/** TOC, stored data and decoded data have distinct checksum scopes. */
export interface XarReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** Result of the checksum of the stored data. */
  readonly archived: XarChecksumStatusType;
  /** Result of the checksum of the extracted data. */
  readonly extracted: XarChecksumStatusType;
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Bounded read-only index; original source and any credential/resource owners remain borrowed. */
export interface XarArchive {
  /** Always `"xar"`. */
  readonly format: "xar";
  /** Table of contents profile that the reader supports. */
  readonly profile: "apple-v1";
  /** Entries in the order of the file. */
  readonly entries: readonly XarEntryType[];
  /** Absolute byte offset of the heap, the base of entry and attribute extents. */
  readonly heapOffset: number;
  /** Checksum of the table of contents and the result of its check. */
  readonly toc: { readonly checksum: "none" | "sha1" | "sha256" | "sha512"; readonly status: XarChecksumStatusType };
  /** Identity and stability of the byte source. */
  readonly provenance: {
    readonly identity?: string;
    readonly stability: "immutable" | "provider" | "caller" | "unverified";
  };
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /**
   * Reads entry `id` into memory, within the archive limits and `options`.
   * @param id Entry ID from the archive index.
   * @param options Limits and cancellation for this read.
   */
  read(id: number, options?: XarReadOptionsType): Promise<XarReadType>;
  /** Preflight the known member work and return owned results only after the whole batch succeeds. */
  readBatch(selections: readonly XarBatchSelectionType[], options?: XarBatchOptionsType): Promise<XarReadType[]>;
  /** Use a stored file body or a stored attribute. The source supplies no per-read checksum guarantee. */
  source(id: number, options?: Omit<XarReadOptionsType, "verify">): ByteSource;
}

/** A declared digest retains its wire algorithm label; unknown labels cannot authorize verification. */
export interface XarChecksumType {
  /** Checksum algorithm, such as `sha1`. */
  readonly algorithm: string;
  /** Checksum value, as hexadecimal text. */
  readonly hex: string;
}
