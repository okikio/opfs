/** Bounded LZ4 frame and sequence decoding; checksum evidence becomes complete only at successful EOF. @module */
import { decodeLz4, type OpenLz4StreamType } from "./stream.ts";
import type { Lz4SequenceOfferType } from "../../native/lz4.ts";
import type {
  Lz4DecoderType,
  Lz4LegacyOptionsType,
  Lz4OptionsType,
  Lz4SequenceDecoderType,
  Lz4SequenceOptionsType,
} from "./types.ts";
export { createLegacyLz4Encoder, createLz4Encoder } from "./write.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export {
  createParallelLegacyLz4Decoder,
  createParallelLegacyLz4Encoder,
  createParallelLz4Decoder,
  createParallelLz4Encoder,
  createParallelLz4SequenceDecoder,
  type ParallelLegacyLz4EncoderOptionsType,
  type ParallelLegacyLz4OptionsType,
  type ParallelLz4EncoderOptionsType,
  type ParallelLz4OptionsType,
  type ParallelLz4SequenceOptionsType,
  serveLz4BlockWorker,
  serveLz4EncodeWorker,
} from "./parallel.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
export type {
  Lz4DecoderType,
  Lz4EncodeResultType,
  Lz4EncoderOptionsType,
  Lz4EncoderType,
  Lz4HeaderType,
  Lz4LegacyEncoderOptionsType,
  Lz4LegacyOptionsType,
  Lz4OptionsType,
  Lz4ResultType,
  Lz4SequenceDecoderType,
  Lz4SequenceOptionsType,
  Lz4SequenceResultType,
  Lz4WriteDictionaryType,
} from "./types.ts";

/**
 * Decode one modern frame, including dependent blocks with a 64 KiB history.
 * Acquires the source reader on first pull and owns it until EOF/cancel/failure.
 * Resolves an optional external dictionary after the descriptor checksum.
 * Rejects skippable/legacy frames, concatenation and trailing bytes.
 * A verified block may be released before a later whole-frame checksum failure.
 */
export function createLz4Decoder(source: ReadableStream<Uint8Array>, options: Lz4OptionsType = {}): Lz4DecoderType {
  const native = options.native;
  const open: OpenLz4StreamType | undefined = options.frameBackend === "native"
    ? (limits) => {
      const frame = native?.createLz4FrameDecoder?.(limits);
      if (!frame?.offer) {
        frame?.[Symbol.dispose]();
        throw new TypeError("Native LZ4 streams require a frame decoder with block admission.");
      }
      return {
        offer: frame.offer.bind(frame),
        dictionary: frame.dictionary,
        close: () => frame[Symbol.dispose](),
      };
    }
    : undefined;
  return decodeLz4(source, options, open);
}

/** Decode one legacy LZ4Demo frame. EOF at a block boundary or a final Linux zero word ends it. */
export function createLegacyLz4Decoder(
  source: ReadableStream<Uint8Array>,
  options: Lz4LegacyOptionsType = {},
): Lz4DecoderType {
  const native = options.native;
  const open: OpenLz4StreamType | undefined = options.frameBackend === "native"
    ? (limits) => {
      const frame = native?.createLegacyLz4FrameDecoder?.(limits);
      if (!frame?.offer) {
        frame?.[Symbol.dispose]();
        throw new TypeError("This backend has no native legacy LZ4 reader with block admission.");
      }
      return { offer: frame.offer.bind(frame), close: () => frame[Symbol.dispose]() };
    }
    : undefined;
  return decodeLz4(source, options, open, undefined, undefined, true);
}

/** Decode successive LZ4 frames and discard skippable payloads under one aggregate budget. */
export function createLz4SequenceDecoder(
  source: ReadableStream<Uint8Array>,
  options: Lz4SequenceOptionsType = {},
): Lz4SequenceDecoderType {
  if (options.allowLegacy && options.sequenceBackend === "native") {
    throw new TypeError("Legacy members require the portable LZ4 sequence cursor.");
  }
  const native = options.native;
  const open: OpenLz4StreamType<Lz4SequenceOfferType> | undefined = options.sequenceBackend === "native"
    ? (limits) => {
      const session = native?.createLz4SequenceSession?.(limits);
      if (!session) throw new TypeError("This backend has no native LZ4 sequence reader.");
      return {
        offer: session.offer.bind(session),
        dictionary: session.dictionary,
        close: () => session[Symbol.dispose](),
      };
    }
    : undefined;
  return decodeLz4(source, options, open, undefined, {
    maxFrames: options.maxFrames,
    allowLegacy: options.allowLegacy,
  });
}
