/** Select an installed-style Wasm delivery before calling the same archive API in a page or Worker. @module */
import { readLzipBuffered } from "#src/archive/lzip.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";

export interface LzipDeliveryType {
  readonly variant: WasmVariantType | "typescript";
  readonly delivery: "raw" | "inline" | "gzip";
}

export async function decodeLzip(
  input: Uint8Array,
  { variant, delivery }: LzipDeliveryType,
): Promise<Uint8Array<ArrayBuffer>> {
  using native = variant === "typescript" ? undefined : delivery === "raw"
    ? await createWasmNative(
      await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"),
    )
    : delivery === "inline"
    ? await createRawEmbeddedWasmNative(variant)
    : await createEmbeddedWasmNative(variant);
  if (native && !native.readLzipMember) throw new TypeError("Missing Lzip kernel in the Wasm artifact.");
  const bytes = await readLzipBuffered(input, { ...(native ? { native } : {}), maxOutputBytes: 47 });
  return new Uint8Array(bytes);
}
