/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Finite input, block, output and work admission. A whole archive is never buffered. */
export interface Lz4OptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  /** Maximum acquired upstream chunk before making an owned snapshot. Default 64 KiB. */
  readonly maxInputChunkBytes?: number;
  /** Largest admitted decoded block. Default and implementation ceiling 4 MiB. */
  readonly maxBlockBytes?: number;
  /** Total block count, including empty blocks. Default 100000. */
  readonly maxBlocks?: number;
  /** Largest returned chunk. Default 64 KiB; implementation ceiling 64 KiB. */
  readonly outputChunkBytes?: number;
}

/** Header checksum has already passed when this metadata becomes available. */
export interface Lz4HeaderType {
  readonly independent: boolean;
  readonly blockBytes: number;
  readonly blockChecksum: boolean;
  readonly contentChecksum: boolean;
  readonly contentSize?: number;
}

/** Cancellation never verifies unconsumed content. Checksums detect corruption, not authentication. */
export interface Lz4ResultType {
  readonly status: "complete" | "cancelled";
  readonly header?: Lz4HeaderType;
  readonly integrity: "checksum-verified" | "checksum-pending" | "not-provided";
  readonly verifiedBlocks: number;
  readonly blocks: number;
  readonly work: FormatWorkType;
}

/** Consume the stream to EOF to receive complete footer evidence; always observe finished for terminal failures. */
export interface Lz4DecoderType {
  readonly stream: ReadableStream<Uint8Array>;
  readonly finished: Promise<Lz4ResultType>;
}
