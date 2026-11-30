/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Memory limits cover decoder-owned typed buffers, not borrowed source allocations or consumer-retained chunks. */
export interface BzipOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly allowUnverifiedSource?: boolean;
  /** Advertised transformed block capacity, not expanded plaintext. Default/maximum 900000 bytes. */
  readonly maxBlockBytes?: number;
  /** Typed scratch capacity. Default 8 MiB; implementation maximum 16 MiB. */
  readonly maxMemoryBytes?: number;
  /** Default 4096; implementation maximum 65536. */
  readonly maxBlocks?: number;
  /** Bits, table updates, MTF moves, BWT visits and expanded bytes. Default 256 Mi; maximum 1 Gi. */
  readonly maxSteps?: number;
  /** Exact source request quantum, 1..65536 bytes. Default 65536. */
  readonly inputChunkBytes?: number;
  /** Maximum returned chunk, 1..65536 bytes. Default 65536. */
  readonly outputChunkBytes?: number;
  /** Borrowed scheduling capability, awaited at finite parser boundaries after 4096 steps and each emitted chunk. */
  readonly yield?: () => Promise<void>;
}

/** All emitted bytes belong to blocks with matching CRC; only complete EOF verifies the combined stream CRC. */
export interface BzipResultType {
  readonly status: "complete" | "cancelled";
  readonly integrity: "checksum-verified" | "checksum-pending";
  readonly blockBytes?: number;
  readonly blocks: number;
  readonly verifiedBlocks: number;
  readonly steps: number;
  readonly memoryBytes: number;
  readonly work: FormatWorkType;
}

/** Observe finished for terminal failure and the in-flight-operation join, including after early cancellation. */
export interface BzipDecoderType {
  readonly stream: ReadableStream<Uint8Array>;
  readonly finished: Promise<BzipResultType>;
}
