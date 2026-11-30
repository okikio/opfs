/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { NativeOptionsType } from "../../native/types.ts";

/** Framing is explicit: raw properties belong to the enclosing format, not an inferred filename. */
export type LzmaFormatType =
  | { readonly format: "alone" }
  | {
    readonly format: "raw-lzma1";
    readonly properties: Uint8Array;
    readonly size?: number;
    readonly marker?: "required" | "optional";
  }
  | { readonly format: "raw-lzma2"; readonly dictionary: number; readonly size?: number };

/** Independent allocation, CPU and logical byte admission. No limit is an elapsed-time promise. */
export interface LzmaLimitsType extends FormatLimitsType, NativeOptionsType {
  /** Default 8 MiB; implementation ceiling 64 MiB. */ readonly maxDictionaryBytes?: number;
  /** Dictionary, probability arrays, packed cursor and output quantum. Default 16 MiB; ceiling 65 MiB. */ readonly maxMemoryBytes?:
    number;
  /** Default 64 Mi; ceiling 512 Mi binary range decisions. */ readonly maxDecisions?: number;
  /** Default 128 Mi; ceiling 1 Gi work units: range decisions, model resets and dictionary bytes written. */ readonly maxSteps?:
    number;
  /** Default 100,000; ceiling 1,000,000 LZMA2 chunks. */ readonly maxChunks?: number;
  /** Exact source request quantum, default 65,536, range 1..65,536. */ readonly inputChunkBytes?: number;
  /** Optional caller-owned task scheduling boundary, awaited after every output quantum. */ readonly yield?: () =>
    Promise<void>;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
}

/** Format options are copied synchronously, including the raw LZMA1 property bytes. */
export type LzmaOptionsType = LzmaFormatType & LzmaLimitsType;

/** Structural termination is separate from checksums; neither raw codec supplies authentication. */
export interface LzmaResultType {
  /** `complete` when the stream ended, `cancelled` when the reader cancelled it. */
  readonly status: "complete" | "cancelled";
  /** How the stream ended: an end marker, the declared size, the LZMA2 end byte, or not yet. */
  readonly termination: "end-marker" | "size" | "lzma2-end" | "pending";
  /** These bytes have no checksum or authentication. */
  readonly integrity: "none";
  /** Dictionary size of the stream, in bytes. */
  readonly dictionaryBytes: number;
  /** Range coder decisions that the decoder made. */
  readonly decisions: number;
  /** Decoder steps that were used. */
  readonly steps: number;
  /** LZMA2 chunks that were decoded. */
  readonly chunks: number;
  /** Work charged while opening. */
  readonly work: FormatWorkType;
}

/** The caller owns stream consumption/cancellation. The source remains borrowed and is never closed. */
export interface LzmaDecoderType {
  /** The decoded bytes. The caller reads or cancels this stream. */
  readonly stream: ReadableStream<Uint8Array>;
  /** Settles with the result when the stream finished. */
  readonly finished: Promise<LzmaResultType>;
}
