/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { LzmaLimitsType } from "../../codec/lzma/mod.ts";
import type { NativeOptionsType } from "../../native/types.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Codec CPU counters are cumulative across all blocks selected by one read. Memory is bounded per active decoder. */
export type XzLzmaOptionsType = Pick<
  LzmaLimitsType,
  "maxDictionaryBytes" | "maxMemoryBytes" | "maxDecisions" | "maxSteps" | "maxChunks" | "inputChunkBytes" | "yield"
>;

/** Metadata admission is separate from declared decoded size and selected output. */
export interface XzOpenOptionsType extends FormatLimitsType, NativeOptionsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Default 8 MiB, admitted before the index allocation. */ readonly maxIndexBytes?: number;
  /** Default 100,000 materialized records. */ readonly maxBlocks?: number;
  /** Default 1 MiB trailing zero padding, in multiples of four bytes. */ readonly maxPaddingBytes?: number;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
  /** Options for the LZMA2 decoder. */
  readonly lzma?: XzLzmaOptionsType;
}

/** Each range decodes only intersecting blocks, from each block's own beginning. */
export interface XzReadOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Default true drains each selected block and validates its terminal state and CRC, when provided. */ readonly verify?:
    boolean;
  /** Options for the LZMA2 decoder. */
  readonly lzma?: XzLzmaOptionsType;
}

/** Physical ranges are exact; decoded sizes remain declarations until a successful complete block decode. */
export interface XzBlockType {
  /** Position of the block, from 0. */
  readonly id: number;
  /** Byte offset of the block in the file. */
  readonly offset: number;
  /** Size of the block header in bytes. */
  readonly headerBytes: number;
  /** Byte offset of the compressed data in the file. */
  readonly compressedOffset: number;
  /** Size of the compressed data in bytes. */
  readonly compressedBytes: number;
  /** Size of the block padding in bytes. */
  readonly paddingBytes: number;
  /** Byte offset of the check field in the file. */
  readonly checkOffset: number;
  /** Size of the check field in bytes. */
  readonly checkBytes: number;
  /** Unpadded size of the block, as the index records it. */
  readonly unpaddedBytes: number;
  /** Offset of the block data in the decoded stream. */
  readonly decodedOffset: number;
  /** Size of the decoded block data in bytes. */
  readonly decodedBytes: number;
  /** LZMA2 dictionary size of the block, in bytes. */
  readonly dictionary: number;
}

/** Checks describe decoded block bytes, not compressed extents, index metadata or authentication. */
export interface XzCheckType {
  /** Position of the block that the check covers. */
  readonly blockId: number;
  /** `complete` when the whole block was decoded, `prefix` when only its start was decoded. */
  readonly decoding: "complete" | "prefix";
  /** Result of the block check. */
  readonly integrity: "crc32-verified" | "crc64-verified" | "sha256-verified" | "pending" | "not-provided";
  /** Expected CRC value, when the check is CRC-32 or CRC-64. */
  readonly crc?: number;
  /** CRC64/XZ evidence uses exactly sixteen lowercase hex digits, preserving every bit. */
  readonly crc64?: string;
  /** The stored SHA-256 block check as 64 lowercase hex digits. Integrity of decoded bytes, not authentication. */
  readonly sha256?: string;
}

/** Retains only selected output. Counter totals include discarded decoded prefixes and LZMA2 framing. */
export interface XzReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** Block checks that apply to the read. */
  readonly checks: readonly XzCheckType[];
  /** Work charged by this read. */
  readonly work: FormatWorkType;
  /** Range coder decisions that the LZMA2 decoder made. */
  readonly decisions: number;
  /** Decoder steps that the read used. */
  readonly steps: number;
  /** LZMA2 chunks that the read decoded. */
  readonly chunks: number;
}

/** One borrowed single-stream container; metadata CRCs do not verify its compressed payload. */
export interface XzArchive {
  /** Size of the decoded stream in bytes. */
  readonly size: number;
  /** Check type of the stream. */
  readonly check: "crc32" | "crc64" | "sha256" | "none";
  /** Size of the stream padding in bytes. */
  readonly paddingBytes: number;
  /** Blocks in stream order. */
  readonly blocks: readonly XzBlockType[];
  /** The CRC-32 checks of the stream header, footer, index and block headers passed. */
  readonly metadata: {
    readonly header: "crc32-verified";
    readonly footer: "crc32-verified";
    readonly index: "crc32-verified";
    readonly blockHeaders: "crc32-verified";
  };
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /** Identity and stability of the byte source that the reader uses. */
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
