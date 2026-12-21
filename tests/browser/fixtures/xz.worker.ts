/// <reference lib="webworker" />

import { openXz } from "../../../src/archive/xz/mod.ts";
import { createByteSource } from "../../../src/source.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "../../../src/native/embedded.ts";
import { createWasmNative } from "../../../src/native/wasm.ts";

/** A dedicated worker borrows shared inputs and owns transferred inputs. */
interface RequestType {
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly output?: SharedArrayBuffer;
  readonly ready?: SharedArrayBuffer;
  readonly transfer: boolean;
  readonly variant: WasmVariantType | "typescript";
  readonly embedded: boolean;
  readonly offset: number;
  readonly length: number;
}

/** Only the worker owns its decoder. The shared transport never exposes Wasm memory. */
async function read(data: RequestType): Promise<{ bytes: Uint8Array<ArrayBuffer>; simd: boolean }> {
  const input = new Uint8Array(data.input);
  if (data.variant === "typescript") {
    const archive = await openXz(createByteSource(input));
    const { bytes } = await archive.read({ offset: data.offset, length: data.length });
    return { bytes: bytes.slice(), simd: false };
  }
  const raw = data.variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm";
  const response = data.embedded ? undefined : await fetch(raw);
  using native = response ? await createWasmNative(response) : await createEmbeddedWasmNative(data.variant);
  return { bytes: native.readXz(input, data.offset, data.length), simd: native.xzSimd };
}

globalThis.addEventListener("message", async ({ data }: MessageEvent<RequestType>) => {
  try {
    const { bytes: output, simd } = await read(data);
    if (data.output && data.ready) {
      new Uint8Array(data.output).set(output);
      Atomics.store(new Int32Array(data.ready), 0, 1);
      globalThis.postMessage({ simd });
    } else {
      globalThis.postMessage({ output, simd }, { transfer: data.transfer ? [output.buffer] : [] });
    }
  } catch (error) {
    globalThis.postMessage({ error: String(error) });
  }
});
