/** Select a ZIP method-8 decoder without acquiring its compressed source. @module */
import { toRequestBytes } from "../../bytes.ts";
import { decompressDeflate } from "../../codec/inflate.ts";
import type { Native } from "../../native/types.ts";
import type { ZipInflateType } from "./types.ts";

/**
 * Preserve an explicit factory's failures. Use the portable parser for completed reads because some host
 * decoders deliver full output for a truncated final block. Native decoding remains useful for previews.
 */
export function zipInflate(
  complete: boolean,
  factory?: ZipInflateType,
  native?: Native,
): ReadableWritablePair<Uint8Array, Uint8Array> | undefined {
  if (factory) return factory();
  if (complete || native?.createDeflateDecoder) return undefined;
  try {
    const Decoder = globalThis.DecompressionStream;
    if (typeof Decoder !== "function") return undefined;
    const decoder = new Decoder("deflate-raw");
    // Web compression takes a fixed BufferSource. The ZIP input may have shared backing.
    const input = new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
      transform(bytes, output) {
        output.enqueue(toRequestBytes(bytes));
      },
    });
    return { readable: input.readable.pipeThrough(decoder), writable: input.writable };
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
  native?: Native,
): ReadableStream<Uint8Array> {
  return decompressDeflate(input, "deflate-raw", {
    ...(native === undefined ? {} : { native }),
    maxSourceBytes: compressedBytes,
    maxDecodedBytes,
    maxOutputBytes: maxDecodedBytes,
    maxRequests: Math.ceil(compressedBytes / chunkBytes) + 1,
  });
}
