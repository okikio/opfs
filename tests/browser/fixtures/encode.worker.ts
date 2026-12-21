/// <reference lib="webworker" />

import { compressStream } from "#src/codec/native.ts";
import { createEmbeddedWasmNative } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";
import { toByteStream } from "#src/stream/source.ts";

export interface EncodeRequestType {
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly format: "gzip" | "deflate" | "deflate-raw";
  readonly output?: SharedArrayBuffer;
  readonly dictionary?: Uint8Array;
  readonly wasm?: { readonly variant: "scalar" | "simd"; readonly delivery: "raw" | "inline" | "gzip" };
}

// Disable native compression inside this dedicated test Worker only.
Object.defineProperty(globalThis, "CompressionStream", { value: undefined });
/** Return owned bytes before closing the temporary backend. */
async function encode(data: EncodeRequestType): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(data.input);
  const options = data.dictionary ? { zlibDictionary: data.dictionary } : {};
  if (!data.wasm) {
    const stream = compressStream(toByteStream(bytes), data.format, { ...options, outputChunkBytes: 257 });
    return new Response(stream).arrayBuffer();
  }
  const { variant, delivery } = data.wasm;
  using native = delivery === "inline"
    ? await createRawEmbeddedWasmNative(variant)
    : delivery === "gzip"
    ? await createEmbeddedWasmNative(variant)
    : await createWasmNative(await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"));
  if (data.dictionary && !native.createZlibDictionaryEncoder) {
    throw new Error("This artifact does not expose preset zlib encoding.");
  }
  const stream = compressStream(toByteStream(bytes), data.format, {
    ...options,
    native,
    compressionStrategy: "fixed",
    inputChunkBytes: 719,
    outputChunkBytes: 257,
  });
  return await new Response(stream).arrayBuffer();
}

globalThis.addEventListener("message", async ({ data }: MessageEvent<EncodeRequestType>) => {
  try {
    const buffer = await encode(data);
    if (data.output) {
      new Uint8Array(data.output).set(new Uint8Array(buffer));
      globalThis.postMessage({ length: buffer.byteLength });
    } else {
      globalThis.postMessage({ buffer }, { transfer: [buffer] });
    }
  } catch (reason) {
    globalThis.postMessage({ error: String(reason) });
  }
}, { once: true });
