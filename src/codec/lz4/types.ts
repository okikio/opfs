/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { NativeOptionsType } from "../../native/types.ts";

/** Finite input, block, output and work admission. A whole archive is never buffered. */
export interface Lz4OptionsType extends FormatLimitsType, NativeOptionsType {
  /** Select the native frame reader from `native`. The default uses the portable frame parser. */
  readonly frameBackend?: "portable" | "native";
  /** Cancels the operation. The caller keeps ownership of the signal. */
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
  /** True when each block is independent of earlier blocks. */
  readonly independent: boolean;
  /** Largest block size from the frame descriptor, in bytes. */
  readonly blockBytes: number;
  /** True when each block has a checksum. */
  readonly blockChecksum: boolean;
  /** True when the frame has a content checksum. */
  readonly contentChecksum: boolean;
  /** Decoded size from the frame descriptor, when it gives one. */
  readonly contentSize?: number;
}

/** Cancellation never verifies unconsumed content. Checksums detect corruption, not authentication. */
export interface Lz4ResultType {
  /** `complete` when the frame ended, `cancelled` when the reader cancelled it. */
  readonly status: "complete" | "cancelled";
  /** The frame header, after it was read. */
  readonly header?: Lz4HeaderType;
  /** `checksum-verified` when each checksum matched, `checksum-pending` before the end, `not-provided` when the frame has no checksum. */
  readonly integrity: "checksum-verified" | "checksum-pending" | "not-provided";
  /** Blocks whose checksum was checked. */
  readonly verifiedBlocks: number;
  /** Blocks that were decoded. */
  readonly blocks: number;
  /** Work charged while opening. */
  readonly work: FormatWorkType;
}

/** Consume the stream to EOF to receive complete footer evidence; always observe finished for terminal failures. */
export interface Lz4DecoderType {
  /** The decoded bytes. The caller reads or cancels this stream. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Settles with the result when the stream finished. */
  readonly finished: Promise<Lz4ResultType>;
}

/** Policy for successive modern frames with optional skippable records. Limits apply to the whole source. */
export interface Lz4SequenceOptionsType extends Omit<Lz4OptionsType, "frameBackend"> {
  /** Select a whole-sequence native session. The default keeps the sequence cursor in TypeScript. */
  readonly sequenceBackend?: "portable" | "native";
  /** Total number of modern and skippable frames. Defaults to 4096. */
  readonly maxFrames?: number;
}

/** A completed or cancelled sequence. Counts describe frames whose entire encoded extent was consumed. */
export interface Lz4SequenceResultType {
  readonly status: "complete" | "cancelled";
  /** Modern frames that reached their end marker and passed any content checksum. */
  readonly frames: number;
  /** Completed modern frames that carried a content checksum. */
  readonly verifiedFrames: number;
  /** Completed skippable records and their payload bytes, excluding their eight-byte headers. */
  readonly skippedFrames: number;
  readonly skippedBytes: number;
  /** Decoded blocks and the subset with a verified encoded block checksum. */
  readonly blocks: number;
  readonly verifiedBlocks: number;
  readonly work: FormatWorkType;
}

/** Consume decoded bytes in order and await the result for complete sequence evidence. */
export interface Lz4SequenceDecoderType {
  readonly stream: ReadableStream<Uint8Array>;
  readonly finished: Promise<Lz4SequenceResultType>;
}
