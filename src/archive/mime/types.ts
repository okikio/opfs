/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Ordered raw header meaning: unfolding removes CRLF but preserves following space/tab. */
export interface MimeFieldType {
  /** Field name, as written. */
  readonly name: string;
  /** Field value, with folded lines joined. */
  readonly value: string;
}

/** One physical MIME entity; ordinal identity never depends on a filename or Content-ID. */
export interface MimeEntryType {
  /** Position of the entry in the file, from 0. It is unique in one opened file. */
  readonly id: number;
  /** ID of the parent multipart entry, or `null` for the root. */
  readonly parent: number | null;
  /** Media type from `Content-Type`, in lower case. */
  readonly type: string;
  /** Declared charset; absent text charsets default to us-ascii. No text rendering occurs. */
  readonly charset: string | undefined;
  /** Value of `Content-Transfer-Encoding`, in lower case. */
  readonly encoding: string;
  /** Header fields in order. */
  readonly fields: readonly MimeFieldType[];
  /** Original header extent in source bytes, including the terminating blank line. */
  readonly headerOffset: number;
  /** Size of the header in bytes. */
  readonly headerSize: number;
  /** Encoded stored block offset and byte length, excluding delimiter-owned CRLF. */
  readonly offset: number;
  /** Size of the body in bytes. */
  readonly size: number;
  /** File name from `Content-Disposition` or `Content-Type`, or `undefined` when there is none. */
  readonly filename: string | undefined;
  /** Unsupported display encodings remain available in fields and never receive a guessed name. */
  readonly filenameStatus: "missing" | "decoded" | "unsupported";
  /** Untrusted MIME declarations, never evidence that cryptography was checked. */
  readonly protection: "none" | "signed-unverified" | "encrypted-opaque" | "opaque-security";
}

/** Metadata limits are caller safety policy, not a claim of complete RFC semantic validation. */
export interface MimeOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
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
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
}

/** Prefix offsets count decoded bytes and can require scanning all earlier encoded bytes. */
export interface MimePrefixOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First body byte to read. Default `0`. */
  readonly offset?: number;
}

/** complete describes encoding examination, not authentication or the bytes returned by a range. */
export interface MimeReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** These bytes have no checksum or authentication. */
  readonly integrity: "none";
  /** True when the bytes reach the end of the body. */
  readonly complete: boolean;
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** A borrowed stable source and a bounded physical MIME tree, with no renderer or resolver. */
export interface MimeArchive {
  /** Entries in the order of the file. */
  readonly entries: readonly MimeEntryType[];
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
