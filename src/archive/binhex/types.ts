/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Fork names describe two separate byte streams, not filesystem paths. */
export type BinHexForkType = "data" | "resource";

/** Every later replay retains these opening limits, ledger and abort authority. */
export interface BinHexOpenOptionsType extends FormatLimitsType {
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
  readonly signal?: AbortSignal;
  readonly offset?: number;
  readonly length?: number;
  /** Default: true. Consume the selected fork suffix and CRC before successful completion. */
  readonly verify?: boolean;
}

/** Evidence applies only to completed components; no CRC authenticates a publisher. */
export interface BinHexEvidenceType {
  readonly header: "crc16-verified";
  readonly data: "crc16-verified" | "pending";
  readonly resource: "crc16-verified" | "pending";
  readonly terminal: "verified" | "pending";
  readonly cancelled: boolean;
  readonly paddingPolicy: "canonical" | "convert-binhex";
  /** Null until terminal framing completes; otherwise the observed literal packed zero count. */
  readonly terminalPaddingBytes: number | null;
  readonly work: FormatWorkType;
}

/** Read returns bytes only after its requested verification has completed. */
export interface BinHexReadType extends BinHexEvidenceType {
  readonly bytes: Uint8Array;
}

/** Emitted chunks are provisional until finished verifies the relevant complete fork. */
export interface BinHexStreamType {
  readonly stream: ReadableStream<Uint8Array>;
  readonly finished: Promise<BinHexEvidenceType>;
}

/** Borrowed nested-source policy. Each read replays all preceding encoded content. */
export interface BinHexMemberOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** A single file with two independent forks. No host path or extraction semantics are implied. */
export interface BinHexArchive {
  readonly name: string;
  /** Raw metadata getters return a new owned copy on every access. */
  readonly rawName: Uint8Array;
  readonly type: Uint8Array;
  readonly creator: Uint8Array;
  readonly flags: number;
  readonly dataSize: number;
  readonly resourceSize: number;
  readonly preambleProfile: "rfc1741" | "macutils";
  readonly headerIntegrity: "crc16-verified";
  readonly paddingPolicy: "canonical" | "convert-binhex";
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
