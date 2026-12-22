/// <reference lib="webworker" />

import { createBzipDecoder } from "#src/codec/bzip/mod.ts";
import { createBlobSource } from "#src/source.ts";
import { createEmbeddedWasmNative } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";

export interface BzipRequestType {
  readonly variant: "portable" | "scalar" | "simd";
  readonly delivery: "raw" | "inline" | "gzip";
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly output?: SharedArrayBuffer;
}

globalThis.addEventListener("message", async ({ data }: MessageEvent<BzipRequestType>) => {
  try {
    const { variant, delivery, input, output } = data;
    using native = variant === "portable"
      ? undefined
      : delivery === "inline"
      ? await createRawEmbeddedWasmNative(variant)
      : delivery === "gzip"
      ? await createEmbeddedWasmNative(variant)
      : await createWasmNative(
        await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"),
      );
    const source = createBlobSource(new Blob([new Uint8Array(input).slice()]));
    const decoder = createBzipDecoder(source, native ? { native, streamBackend: "native" } : {});
    const bytes = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
    const receipt = await decoder.finished;
    if (output) {
      new Uint8Array(output).set(bytes);
      globalThis.postMessage({ receipt });
    } else {
      globalThis.postMessage({ receipt, bytes }, { transfer: [bytes.buffer] });
    }
  } catch (error) {
    globalThis.postMessage({ error: String(error) });
  }
}, { once: true });
