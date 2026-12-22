/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { NativeOptionsType } from "../../native/types.ts";
import type { BzipWorkerOptionsType } from "./worker.ts";

/** Memory limits cover decoder-owned typed buffers, not borrowed source allocations or consumer-retained chunks. */
export interface BzipOptionsType extends FormatLimitsType, NativeOptionsType {
  /** Select a whole-member Rust session. The default keeps framing in TypeScript. */
  readonly streamBackend?: "portable" | "native";
  /** Offload inverse BWT and CRC to bounded, owned Workers. Uses portable framing, local limits and Worker scheduling. */
  readonly verificationWorker?: BzipWorkerOptionsType;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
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
  /** `complete` when the stream ended, `cancelled` when the reader cancelled it. */
  readonly status: "complete" | "cancelled";
  /** `checksum-verified` when every block CRC and the stream CRC matched, else `checksum-pending`. */
  readonly integrity: "checksum-verified" | "checksum-pending";
  /** Block size from the stream header, in bytes. */
  readonly blockBytes?: number;
  /** Blocks that were decoded. */
  readonly blocks: number;
  /** Blocks whose CRC was checked. */
  readonly verifiedBlocks: number;
  /** Decoder steps that were used. */
  readonly steps: number;
  /** Decoder memory that was allocated, in bytes. */
  readonly memoryBytes: number;
  /** Work charged while opening. */
  readonly work: FormatWorkType;
}

/** Observe finished for terminal failure and the in-flight-operation join, including after early cancellation. */
export interface BzipDecoderType {
  /** The decoded bytes. The caller reads or cancels this stream. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Settles with the result when the stream finished. */
  readonly finished: Promise<BzipResultType>;
}
