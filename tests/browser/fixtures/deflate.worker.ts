/// <reference lib="webworker" />

import { decompressStream } from "#src/codec/native.ts";
import { decompressDeflate } from "#src/codec/inflate.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";
import { toByteStream } from "#src/stream/source.ts";

/** The caller keeps shared input immutable until this worker publishes the verified output. */
export interface DeflateWorkerRequest {
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly variant: WasmVariantType | "typescript";
  readonly delivery: "raw" | "inline" | "gzip";
  readonly format: "gzip" | "deflate" | "deflate-raw";
  readonly length: number;
  readonly concatenatedGzip?: boolean;
  readonly dictionary?: Uint8Array;
  readonly output?: SharedArrayBuffer;
}

async function read(request: DeflateWorkerRequest): Promise<Uint8Array> {
  const bytes = new Uint8Array(request.input);
  const options = {
    maxOutputBytes: request.length,
    ...(request.concatenatedGzip ? { concatenatedGzip: true } : {}),
    ...(request.dictionary ? { zlibDictionary: request.dictionary } : {}),
  };
  if (request.variant === "typescript") {
    return new Uint8Array(
      await new Response(decompressDeflate(toByteStream(bytes), request.format, options))
        .arrayBuffer(),
    );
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
  return new Uint8Array(await new Response(output).arrayBuffer());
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
    globalThis.postMessage({ error: String(reason) });
  }
}, { once: true });
