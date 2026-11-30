/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Ordered raw header meaning: unfolding removes CRLF but preserves following space/tab. */
export interface MimeFieldType {
  readonly name: string;
  readonly value: string;
}

/** One physical MIME entity; ordinal identity never depends on a filename or Content-ID. */
export interface MimeEntryType {
  readonly id: number;
  readonly parent: number | null;
  readonly type: string;
  /** Declared charset; absent text charsets default to us-ascii. No text rendering occurs. */
  readonly charset: string | undefined;
  readonly encoding: string;
  readonly fields: readonly MimeFieldType[];
  /** Original header extent in source bytes, including the terminating blank line. */
  readonly headerOffset: number;
  readonly headerSize: number;
  /** Encoded stored block offset and byte length, excluding delimiter-owned CRLF. */
  readonly offset: number;
  readonly size: number;
  readonly filename: string | undefined;
  /** Unsupported display encodings remain available in fields and never receive a guessed name. */
  readonly filenameStatus: "missing" | "decoded" | "unsupported";
  /** Untrusted MIME declarations, never evidence that cryptography was checked. */
  readonly protection: "none" | "signed-unverified" | "encrypted-opaque" | "opaque-security";
}

/** Metadata limits are caller safety policy, not a claim of complete RFC semantic validation. */
export interface MimeOpenOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly allowUnverifiedSource?: boolean;
  /** Accept fatal UTF8 header values per RFC 6532, rather than ASCII only. Default false. */
  readonly utf8Headers?: boolean;
  /** Total physical entities including the root. Default 1000. */
  readonly maxParts?: number;
  /** Maximum child nesting; root depth is zero. Default 16. */
  readonly maxDepth?: number;
  /** Per-entity header bytes including CRLF and blank line. Default 64 KiB. */
  readonly maxHeaderBytes?: number;
  /** Physical header line bytes excluding CRLF. Default 998. */
  readonly maxLineBytes?: number;
  /** Fields per entity, excluding folded continuation lines. Default 128. */
  readonly maxFields?: number;
  /** Cumulative original header byte extents across all entities. Default 4 MiB. */
  readonly maxMetadataBytes?: number;
  /** Space/tab bytes following a boundary marker. Default 256. */
  readonly maxBoundaryPadding?: number;
  /** Source read chunk ceiling, 1..65536 bytes; default 4096. Also permits chunk-boundary regression checks. */
  readonly maxChunkBytes?: number;
}

/** Decoded offset/length. read() drains the entire encoding even for a selected range. */
export interface MimeReadOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly offset?: number;
  readonly length?: number;
}

/** Prefix offsets count decoded bytes and can require scanning all earlier encoded bytes. */
export interface MimePrefixOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly offset?: number;
}

/** complete describes encoding examination, not authentication or the bytes returned by a range. */
export interface MimeReadType {
  readonly bytes: Uint8Array;
  readonly integrity: "none";
  readonly complete: boolean;
  readonly work: FormatWorkType;
}

/** A borrowed stable source and a bounded physical MIME tree, with no renderer or resolver. */
export interface MimeArchive {
  readonly entries: readonly MimeEntryType[];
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
  read(id: number, options?: MimeReadOptionsType): Promise<MimeReadType>;
  /**
   * Reads at most `maximum` decoded bytes from the start of part `id`.
   * @param id Part ID from the index.
   * @param maximum Largest number of bytes to return.
   * @param options Limits and cancellation for this read.
   */
  prefix(id: number, maximum: number, options?: MimePrefixOptionsType): Promise<MimeReadType>;
  /**
   * Reads part `id` as stored, without decoding its transfer encoding.
   * @param id Part ID from the index.
   * @param options Limits and cancellation for this read.
   */
  readRaw(id: number, options?: MimeReadOptionsType): Promise<MimeReadType>;
  /**
   * Reads the header block of part `id`.
   * @param id Part ID from the index.
   * @param options Limits and cancellation for this read.
   */
  readHeaders(id: number, options?: FormatLimitsType & { readonly signal?: AbortSignal }): Promise<MimeReadType>;
}
