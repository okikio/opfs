/// <reference lib="webworker" />

import { readSnappy } from "#src/archive/snappy.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";
import { createByteSource } from "#src/source.ts";

export interface SnappyWorkerRequestType {
  /** Shared input must stay immutable until the Worker returns its verified chunks. */
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly variant: WasmVariantType | "typescript";
  readonly delivery: "file" | "inline" | "gzip";
}

globalThis.addEventListener("message", async ({ data }: MessageEvent<SnappyWorkerRequestType>) => {
  try {
    const { variant, delivery } = data;
    using native = variant === "typescript"
      ? undefined
      : delivery === "inline"
      ? await createRawEmbeddedWasmNative(variant)
      : delivery === "gzip"
      ? await createEmbeddedWasmNative(variant)
      : await createWasmNative(
        await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"),
      );
    if (native && !native.readSnappyChunk) throw new Error("Missing Snappy Wasm binding.");
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    for await (
      const chunk of readSnappy(createByteSource(new Uint8Array(data.input)), {
        ...(native ? { native } : {}),
        maxOutputBytes: 65545,
      })
    ) chunks.push(new Uint8Array(chunk));
    globalThis.postMessage({ chunks }, chunks.map(({ buffer }) => buffer));
  } catch (reason) {
    globalThis.postMessage({ error: String(reason) });
  }
}, { once: true });
