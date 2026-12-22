/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { NativeOptionsType } from "../../native/types.ts";

/** Finite input, block, output and work admission. A whole archive is never buffered. */
export interface Lz4OptionsType extends FormatLimitsType, NativeOptionsType {
  /** Select the native frame reader from `native`. The default uses the portable frame parser. */
  readonly frameBackend?: "portable" | "native";
  /**
   * Resolve the external dictionary once per validated frame. An absent ID is passed as undefined.
   * A tagged frame requires a result. The reader snapshots at most the last 64 KiB.
   */
  readonly dictionary?: (id: number | undefined) => Uint8Array | undefined;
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

/** One legacy frame with the usual stream budgets and optional raw block kernels. */
export interface Lz4LegacyOptionsType extends Omit<Lz4OptionsType, "dictionary" | "maxBlockBytes"> {
  /** Maximum decoded bytes per block. Defaults to the legacy format ceiling of 8 MiB. */
  readonly maxBlockBytes?: number;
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
  /** The frame descriptor’s unsigned dictionary ID, when present. */
  readonly dictionaryId?: number;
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

/** Policy for successive LZ4 frames and skippable records. Limits apply to the whole source. */
export interface Lz4SequenceOptionsType extends Omit<Lz4OptionsType, "frameBackend"> {
  /** Select a whole-sequence native session. The default keeps the sequence cursor in TypeScript. */
  readonly sequenceBackend?: "portable" | "native";
  /** Admit legacy members and return separate legacy counts. Defaults to false. */
  readonly allowLegacy?: boolean;
  /** Total number of modern, skippable and admitted legacy frames. Defaults to 4096. */
  readonly maxFrames?: number;
}

/** A completed or cancelled sequence. Counts describe frames whose entire encoded extent was consumed. */
export interface Lz4SequenceResultType {
  /** Complete after the stream reaches its terminal boundary, or cancelled when the caller stops it. */
  readonly status: "complete" | "cancelled";
  /** Modern frames that reached their end marker and passed any content checksum. */
  readonly frames: number;
  /** Completed modern frames that carried a content checksum. */
  readonly verifiedFrames: number;
  /** Completed legacy frames. Present when legacy members are enabled. */
  readonly legacyFrames?: number;
  /** Completed skippable records and their payload bytes, excluding their eight-byte headers. */
  readonly skippedFrames: number;
  /** Payload bytes skipped across skippable frames. */
  readonly skippedBytes: number;
  /** Decoded blocks and the subset with a verified encoded block checksum. */
  readonly blocks: number;
  /** Number of blocks with a declared checksum that was checked successfully. */
  readonly verifiedBlocks: number;
  /** Measured work accumulated by the operation, including any work before cancellation. */
  readonly work: FormatWorkType;
}

/** Consume decoded bytes in order and await the result for complete sequence evidence. */
export interface Lz4SequenceDecoderType {
  /** Stream of output bytes. Cancelling the stream stops the operation. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Settles with terminal work and status after consumption or cancellation. Failures reject it. */
  readonly finished: Promise<Lz4SequenceResultType>;
}

/** Preset history for each independent block and its optional frame descriptor ID. */
export interface Lz4WriteDictionaryType {
  /** The encoder copies at most the final 64 KiB before it acquires the source. */
  readonly bytes: Uint8Array;
  /** Optional unsigned 32-bit ID, including zero. Omit it when both peers agree out of band. */
  readonly id?: number;
}

/** Configure one version-1 frame. All byte and request limits apply across its complete stream. */
export interface Lz4EncoderOptionsType extends FormatLimitsType, NativeOptionsType {
  /** Use independent blocks by default. Linked blocks reuse the preceding plaintext window. */
  readonly blockMode?: "independent" | "linked";
  /** Supply a preset for each independent block or for the start of a linked frame. */
  readonly dictionary?: Lz4WriteDictionaryType;
  /** Select a whole-frame native writer. The default encodes in portable TypeScript. */
  readonly encoderBackend?: "portable" | "native";
  /** Select one to four native threads with a backend that exposes the incremental threaded writer. */
  readonly nativeWorkers?: number;
  /** Declared maximum and target plaintext block size. Defaults to 64 KiB. */
  readonly blockBytes?: 65536 | 262144 | 1048576 | 4194304;
  /** Try a bounded match search by default. Select stored to skip compression. */
  readonly strategy?: "fast" | "stored";
  /** Append the checksum of each encoded block. Defaults to true. */
  readonly blockChecksum?: boolean;
  /** Append the checksum of the complete plaintext. Defaults to true. */
  readonly contentChecksum?: boolean;
  /** Declare the exact plaintext size up front. Completion rejects if the source length differs. */
  readonly contentSize?: number;
  /** Maximum admitted upstream chunk before making an owned snapshot. Defaults to 64 KiB. */
  readonly maxInputChunkBytes?: number;
  /** Maximum number of blocks written. Defaults to 100000. */
  readonly maxBlocks?: number;
  /** Maximum output chunk size. Defaults to 64 KiB. */
  readonly outputChunkBytes?: number;
  /** Cancels the operation and releases the source reader. The caller owns the signal. */
  readonly signal?: AbortSignal;
}

/** Legacy framing fixes the block size and carries no dictionary, checksum or content size. */
export type Lz4LegacyEncoderOptionsType = Pick<
  Lz4EncoderOptionsType,
  | keyof FormatLimitsType
  | "signal"
  | "maxInputChunkBytes"
  | "maxBlocks"
  | "outputChunkBytes"
  | "native"
  | "encoderBackend"
>;

/** Work charged and blocks admitted to output before normal completion or consumer cancellation. */
export interface Lz4EncodeResultType {
  /** Complete after the stream reaches its terminal boundary, or cancelled when the caller stops it. */
  readonly status: "complete" | "cancelled";
  /** Number of blocks written with LZ4 compressed payloads. */
  readonly compressedBlocks: number;
  /** Number of blocks written as literal payloads. */
  readonly storedBlocks: number;
  /** Measured work accumulated by the operation, including any work before cancellation. */
  readonly work: FormatWorkType;
}

/** Read the encoded frame and observe when framing and cleanup are complete. */
export interface Lz4EncoderType {
  /** Stream of output bytes. Cancelling the stream stops the operation. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Settles with terminal work and status after consumption or cancellation. Failures reject it. */
  readonly finished: Promise<Lz4EncodeResultType>;
}
