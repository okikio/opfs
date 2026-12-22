/** Bounded single-frame LZ4 decoding; checksum evidence becomes complete only at successful EOF. @module */
import { decodeLz4, type OpenLz4FrameStreamType } from "./stream.ts";
import type { Lz4DecoderType, Lz4OptionsType } from "./types.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export { createParallelLz4Decoder, type ParallelLz4OptionsType, serveLz4BlockWorker } from "./parallel.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
export type { Lz4DecoderType, Lz4HeaderType, Lz4OptionsType, Lz4ResultType } from "./types.ts";

/**
 * Decode one modern frame, including dependent blocks with a 64 KiB history.
 * Acquires the source reader on first pull and owns it until EOF/cancel/failure.
 * Rejects dictionaries, skippable/legacy frames, concatenation and trailing bytes.
 * A verified block may be released before a later whole-frame checksum failure.
 */
export function createLz4Decoder(source: ReadableStream<Uint8Array>, options: Lz4OptionsType = {}): Lz4DecoderType {
  const native = options.native;
  const open: OpenLz4FrameStreamType | undefined = options.frameBackend === "native"
    ? (limits) => {
      const frame = native?.createLz4FrameDecoder?.(limits);
      if (!frame?.offer) {
        frame?.[Symbol.dispose]();
        throw new TypeError("Native LZ4 streams require a frame decoder with block admission.");
      }
      return {
        offer: frame.offer.bind(frame),
        close: () => frame[Symbol.dispose](),
      };
    }
    : undefined;
  return decodeLz4(source, options, open);
}
