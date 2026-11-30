/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Checksums are consistency evidence, never proof of a trusted signer. */
export type XarChecksumStatusType = "verified" | "pending" | "not-provided";

/** Heap-relative stored extent. Unknown codecs and EA bytes remain inert metadata. */
export interface XarExtentType {
  readonly offset: number;
  readonly length: number;
  readonly size: number;
  readonly encoding: string;
}

/** A physical ordinal is independent of the archive's declared ID. Links are never followed. */
export interface XarEntryType {
  readonly id: number;
  readonly fileId: string;
  readonly path: string;
  readonly type: string;
  readonly data?: XarExtentType;
  readonly checksums?: { readonly archived?: XarChecksumType; readonly extracted?: XarChecksumType };
  readonly attributes: readonly { readonly name: string; readonly extent: XarExtentType }[];
}

/** Finite TOC admission happens before native decode or XML tree construction. */
export interface XarOpenOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly allowUnverifiedSource?: boolean;
  /** Default true. Header/TOC checksum agreement is required even when false. */
  readonly verifyToc?: boolean;
  /** Caller-supplied whole-buffer digest capability. No global crypto capability is discovered. */
  readonly subtle?: SubtleCrypto;
  /** Default 1 MiB each, hard8 MiB each. */
  readonly maxTocBytes?: number;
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
  readonly signal?: AbortSignal;
  readonly offset?: number;
  readonly length?: number;
  /** Default true: verify all provided supported member digests over complete byte sequences. */
  readonly verify?: boolean;
}

/** TOC, stored data and decoded data have distinct checksum scopes. */
export interface XarReadType {
  readonly bytes: Uint8Array;
  readonly archived: XarChecksumStatusType;
  readonly extracted: XarChecksumStatusType;
  readonly work: FormatWorkType;
}

/** Bounded read-only index; original source and any credential/resource owners remain borrowed. */
export interface XarArchive {
  readonly format: "xar";
  readonly profile: "apple-v1";
  readonly entries: readonly XarEntryType[];
  readonly toc: { readonly checksum: string; readonly status: XarChecksumStatusType };
  readonly provenance: {
    readonly identity?: string;
    readonly stability: "immutable" | "provider" | "caller" | "unverified";
  };
  readonly work: FormatWorkType;
  /**
   * Reads entry `id` into memory, within the archive limits and `options`.
   * @param id Entry ID from the archive index.
   * @param options Limits and cancellation for this read.
   */
  read(id: number, options?: XarReadOptionsType): Promise<XarReadType>;
  /** Stored regular files only. Returned source supplies no per-read member checksum guarantee. */
  source(id: number, options?: Omit<XarReadOptionsType, "verify">): ByteSource;
}

/** A declared digest retains its wire algorithm label; unknown labels cannot authorize verification. */
export interface XarChecksumType {
  readonly algorithm: string;
  readonly hex: string;
}
