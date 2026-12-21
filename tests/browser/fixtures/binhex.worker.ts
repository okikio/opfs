/// <reference lib="webworker" />

import { openBinHex } from "#src/archive/binhex/mod.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";
import { createByteSource } from "#src/source.ts";

/** A Worker owns transferred inputs and borrows shared inputs until replying. */
export interface BinHexWorkerRequest {
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly variant: WasmVariantType | "typescript";
  readonly delivery: "raw" | "inline" | "gzip";
  readonly shared?: SharedArrayBuffer;
}

async function read(request: BinHexWorkerRequest): Promise<Uint8Array> {
  const input = new Uint8Array(request.input);
  if (request.variant === "typescript") {
    const archive = await openBinHex(createByteSource(input));
    return (await archive.read("resource", { offset: 11, length: 499 })).bytes;
  }
  using native = request.delivery === "inline"
    ? await createRawEmbeddedWasmNative(request.variant)
    : request.delivery === "gzip"
    ? await createEmbeddedWasmNative(request.variant)
    : await createWasmNative(
      await fetch(
        request.variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm",
      ),
    );
  return native.readBinHex(input, "resource", 11, 499).bytes;
}

globalThis.addEventListener("message", async ({ data }: MessageEvent<BinHexWorkerRequest>) => {
  try {
    const bytes = await read(data);
    if (data.shared) {
      new Uint8Array(data.shared).set(bytes);
      globalThis.postMessage({ shared: true });
    } else {
      // The message receiver owns this exact copy. No view into Wasm memory can escape.
      const output = Uint8Array.from(bytes);
      globalThis.postMessage({ output }, { transfer: [output.buffer] });
    }
  } catch (reason) {
    globalThis.postMessage({ error: String(reason) });
  }
});
