/** Select a ZIP method-8 decoder without acquiring its compressed source. @module */
import { decompressDeflate } from "../../codec/inflate.ts";
import type { ZipInflateType } from "./types.ts";

/**
 * Preserve an explicit factory's failures. Use the portable parser for completed reads because some host
 * decoders deliver full output for a truncated final block. Native decoding remains useful for previews.
 */
export function zipInflate(
  complete: boolean,
  factory?: ZipInflateType,
): ReadableWritablePair<Uint8Array, Uint8Array> | undefined {
  if (factory) return factory();
  if (complete) return undefined;
  try {
    const Decoder = globalThis.DecompressionStream;
    return typeof Decoder === "function" ? new Decoder("deflate-raw") : undefined;
  } catch {
    return undefined;
  }
}

/** Limit internal decode and feeder work. ZIP owns cancellation, accounting, extent and CRC checks. */
export function zipInflatePortable(
  input: ReadableStream<Uint8Array>,
  compressedBytes: number,
  maxDecodedBytes: number,
  chunkBytes: number,
): ReadableStream<Uint8Array> {
  return decompressDeflate(input, "deflate-raw", {
    maxSourceBytes: compressedBytes,
    maxDecodedBytes,
    maxOutputBytes: maxDecodedBytes,
    maxRequests: Math.ceil(compressedBytes / chunkBytes) + 1,
  });
}
