/// <reference lib="webworker" />

import { decompressStream } from "#src/codec/native.ts";
import { decompressDeflate } from "#src/codec/inflate.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";
import { collectBytes, toByteStream } from "#src/stream/source.ts";

/** The caller keeps shared input immutable until this worker publishes the verified output. */
export interface DeflateWorkerRequest {
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly variant: WasmVariantType | "typescript";
  readonly delivery: "raw" | "inline" | "gzip";
  readonly format: "gzip" | "deflate" | "deflate-raw";
  readonly length: number;
  readonly concatenatedGzip?: boolean;
  readonly maxBlocks?: number;
  readonly dictionary?: Uint8Array;
  readonly output?: SharedArrayBuffer;
}

async function read(request: DeflateWorkerRequest): Promise<Uint8Array> {
  const bytes = new Uint8Array(request.input);
  const options = {
    maxOutputBytes: request.length,
    ...(request.maxBlocks !== undefined ? { maxBlocks: request.maxBlocks } : {}),
    ...(request.concatenatedGzip ? { concatenatedGzip: true } : {}),
    ...(request.dictionary ? { zlibDictionary: request.dictionary } : {}),
  };
  if (request.variant === "typescript") {
    const output = decompressDeflate(toByteStream(bytes), request.format, options);
    return await collectBytes(output, request.length, undefined, "decode DEFLATE", request.format);
  }
  const { variant } = request;
  using wasm = request.delivery === "inline"
    ? await createRawEmbeddedWasmNative(variant)
    : request.delivery === "gzip"
    ? await createEmbeddedWasmNative(variant)
    : await createWasmNative(await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"));
  if (request.concatenatedGzip && !wasm.createGzipMembersDecoder) {
    throw new Error("This artifact does not expose concatenated gzip.");
  }
  if (request.dictionary && !wasm.createZlibDictionaryDecoder) {
    throw new Error("This artifact does not expose preset zlib decoding.");
  }
  const output = decompressStream(toByteStream(bytes), request.format, {
    native: wasm,
    ...options,
    inputChunkBytes: 17,
    outputChunkBytes: 251,
  });
  // Read the stream directly because browser Response bodies can replace its error with a fetch error.
  return await collectBytes(output, request.length, undefined, "decode DEFLATE", request.format);
}

globalThis.addEventListener("message", async ({ data }: MessageEvent<DeflateWorkerRequest>) => {
  try {
    const bytes = await read(data);
    if (data.output) {
      new Uint8Array(data.output).set(bytes);
      globalThis.postMessage({ done: true });
    } else {
      const output = Uint8Array.from(bytes);
      globalThis.postMessage({ output }, { transfer: [output.buffer] });
    }
  } catch (reason) {
    const code = reason instanceof Error && "code" in reason ? reason.code : undefined;
    globalThis.postMessage({ error: String(reason), code });
  }
}, { once: true });
