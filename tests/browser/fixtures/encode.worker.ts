/// <reference lib="webworker" />

import { compressStream } from "#src/codec/native.ts";
import { toByteStream } from "#src/stream/source.ts";

export interface EncodeRequestType {
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly format: "gzip" | "deflate" | "deflate-raw";
  readonly output?: SharedArrayBuffer;
}

// Disable native compression inside this dedicated test Worker only.
Object.defineProperty(globalThis, "CompressionStream", { value: undefined });
globalThis.addEventListener("message", async ({ data }: MessageEvent<EncodeRequestType>) => {
  try {
    const source = toByteStream(new Uint8Array(data.input));
    const stream = compressStream(source, data.format, { outputChunkBytes: 257 });
    const buffer = await new Response(stream).arrayBuffer();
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
