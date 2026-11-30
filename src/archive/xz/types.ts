/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { LzmaLimitsType } from "../../codec/lzma/mod.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Codec CPU counters are cumulative across all blocks selected by one read. Memory is bounded per active decoder. */
export type XzLzmaOptionsType = Pick<
  LzmaLimitsType,
  "maxDictionaryBytes" | "maxMemoryBytes" | "maxDecisions" | "maxSteps" | "maxChunks" | "inputChunkBytes" | "yield"
>;

/** Metadata admission is separate from declared decoded size and selected output. */
export interface XzOpenOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  /** Default 8 MiB, admitted before the index allocation. */ readonly maxIndexBytes?: number;
  /** Default 100,000 materialized records. */ readonly maxBlocks?: number;
  /** Default 1 MiB trailing zero padding, in multiples of four bytes. */ readonly maxPaddingBytes?: number;
  readonly allowUnverifiedSource?: boolean;
  readonly lzma?: XzLzmaOptionsType;
}

/** Each range decodes only intersecting blocks, from each block's own beginning. */
export interface XzReadOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly offset?: number;
  readonly length?: number;
  /** Default true drains each selected block and validates its terminal state and CRC, when provided. */ readonly verify?:
    boolean;
  readonly lzma?: XzLzmaOptionsType;
}

/** Physical ranges are exact; decoded sizes remain declarations until a successful complete block decode. */
export interface XzBlockType {
  readonly id: number;
  readonly offset: number;
  readonly headerBytes: number;
  readonly compressedOffset: number;
  readonly compressedBytes: number;
  readonly paddingBytes: number;
  readonly checkOffset: number;
  readonly checkBytes: number;
  readonly unpaddedBytes: number;
  readonly decodedOffset: number;
  readonly decodedBytes: number;
  readonly dictionary: number;
}

/** Checks describe decoded block bytes, not compressed extents, index metadata or authentication. */
export interface XzCheckType {
  readonly blockId: number;
  readonly decoding: "complete" | "prefix";
  readonly integrity: "crc32-verified" | "crc64-verified" | "sha256-verified" | "pending" | "not-provided";
  readonly crc?: number;
  /** CRC64/XZ evidence uses exactly sixteen lowercase hex digits, preserving every bit. */
  readonly crc64?: string;
  /** The stored SHA-256 block check as 64 lowercase hex digits. Integrity of decoded bytes, not authentication. */
  readonly sha256?: string;
}

/** Retains only selected output. Counter totals include discarded decoded prefixes and LZMA2 framing. */
export interface XzReadType {
  readonly bytes: Uint8Array;
  readonly checks: readonly XzCheckType[];
  readonly work: FormatWorkType;
  readonly decisions: number;
  readonly steps: number;
  readonly chunks: number;
}

/** One borrowed single-stream container; metadata CRCs do not verify its compressed payload. */
export interface XzArchive {
  readonly size: number;
  readonly check: "crc32" | "crc64" | "sha256" | "none";
  readonly paddingBytes: number;
  readonly blocks: readonly XzBlockType[];
  readonly metadata: {
    readonly header: "crc32-verified";
    readonly footer: "crc32-verified";
    readonly index: "crc32-verified";
    readonly blockHeaders: "crc32-verified";
  };
  readonly work: FormatWorkType;
  readonly source: {
    readonly identity?: string;
    readonly stability: "immutable" | "provider" | "caller" | "unverified";
  };
  /**
   * Decodes the stream into memory, within the archive limits.
   * @param options Limits and cancellation for this read.
   */
  read(options?: XzReadOptionsType): Promise<XzReadType>;
}
