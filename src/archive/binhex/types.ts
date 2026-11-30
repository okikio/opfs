/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Fork names describe two separate byte streams, not filesystem paths. */
export type BinHexForkType = "data" | "resource";

/** Every later replay retains these opening limits, ledger and abort authority. */
export interface BinHexOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Default: 4,096 bytes scanned through the opening body colon, including ignored text. */
  readonly maxPreambleBytes?: number;
  /** Default: 64 MiB per declared fork. This does not increase decoded-work limits. */
  readonly maxForkBytes?: number;
  /** Default: 4,096 owned encoded bytes per source request; allowed range: 1–65,536. */
  readonly inputChunkBytes?: number;
  /** Default: canonical. The alternative requires the observed Perl producer's whole-zero packed padding. */
  readonly padding?: "canonical" | "convert-binhex";
  /** Default: rfc1741. The alternative admits only the observed macutils comment. */
  readonly preamble?: "rfc1741" | "rfc1741-or-macutils";
  /** Default: strict ASCII. The callback receives an independent owned name copy. */
  readonly decodeName?: (bytes: Uint8Array) => string;
  /** Default: false. Identity alone does not establish replay stability. */
  readonly allowUnverifiedSource?: boolean;
}

/** Selected output is bounded separately from all preceding and discarded decoded work. */
export interface BinHexReadOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Default: true. Consume the selected fork suffix and CRC before successful completion. */
  readonly verify?: boolean;
}

/** Evidence applies only to completed components; no CRC authenticates a publisher. */
export interface BinHexEvidenceType {
  /** The header CRC-16 was checked. */
  readonly header: "crc16-verified";
  /** `crc16-verified` after the data fork CRC-16 was checked, else `pending`. */
  readonly data: "crc16-verified" | "pending";
  /** `crc16-verified` after the resource fork CRC-16 was checked, else `pending`. */
  readonly resource: "crc16-verified" | "pending";
  /** `verified` after the closing `:` and the padding were checked, else `pending`. */
  readonly terminal: "verified" | "pending";
  /** True when the stream was cancelled before it finished. */
  readonly cancelled: boolean;
  /** Padding rule that the reader applied. */
  readonly paddingPolicy: "canonical" | "convert-binhex";
  /** Null until terminal framing completes; otherwise the observed literal packed zero count. */
  readonly terminalPaddingBytes: number | null;
  /** Work charged while opening. */
  readonly work: FormatWorkType;
}

/** Read returns bytes only after its requested verification has completed. */
export interface BinHexReadType extends BinHexEvidenceType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
}

/** Emitted chunks are provisional until finished verifies the relevant complete fork. */
export interface BinHexStreamType {
  /** The decoded fork bytes. The caller reads or cancels this stream. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Settles with the checks that were complete when the stream finished. */
  readonly finished: Promise<BinHexEvidenceType>;
}

/** Borrowed nested-source policy. Each read replays all preceding encoded content. */
export interface BinHexMemberOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** A single file with two independent forks. No host path or extraction semantics are implied. */
export interface BinHexArchive {
  /** File name from the BinHex header. */
  readonly name: string;
  /** Raw metadata getters return a new owned copy on every access. */
  readonly rawName: Uint8Array;
  /** Four-byte Macintosh file type. */
  readonly type: Uint8Array;
  /** Four-byte Macintosh creator code. */
  readonly creator: Uint8Array;
  /** Finder flags from the header. */
  readonly flags: number;
  /** Size of the data fork in bytes. */
  readonly dataSize: number;
  /** Size of the resource fork in bytes. */
  readonly resourceSize: number;
  /** Text before the BinHex data that the reader accepted. */
  readonly preambleProfile: "rfc1741" | "macutils";
  /** The header CRC-16 was checked. */
  readonly headerIntegrity: "crc16-verified";
  /** Padding rule that the reader applies. */
  readonly paddingPolicy: "canonical" | "convert-binhex";
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /**
   * Decodes one fork into memory, within the archive limits.
   * @param fork The data fork or the resource fork.
   * @param options Limits and cancellation for this read.
   */
  read(fork: BinHexForkType, options?: BinHexReadOptionsType): Promise<BinHexReadType>;
  /**
   * Decodes one fork as a stream, so a large fork does not have to fit in memory.
   * @param fork The data fork or the resource fork.
   * @param options Limits and cancellation for this stream.
   */
  stream(fork: BinHexForkType, options?: BinHexReadOptionsType): BinHexStreamType;
  /** Verify both complete forks and terminal framing without materializing their contents. */
  verify(options?: BinHexMemberOptionsType): Promise<BinHexEvidenceType>;
  /** Partial nested reads are explicitly unverified; opening/member authority remains active. */
  member(fork: BinHexForkType, options?: BinHexMemberOptionsType): ByteSource;
}
