/** Run the same raw block exchange in a browser page or dedicated Worker. @module */
import { decodeLzo1x, encodeLzo1x } from "#src/codec/lzo/mod.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createAscii85EmbeddedWasmNative } from "#src/native/embedded-ascii85.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";
import { createByteSource } from "#src/source.ts";

export interface LzoProfileType {
  readonly variant: WasmVariantType | "typescript";
  readonly delivery: "raw" | "inline" | "gzip" | "gzip-ascii85";
}

/** Use an independently produced block to exercise both directions. */
export async function exchangeLzo(input: Uint8Array, { variant, delivery }: LzoProfileType) {
  if (variant === "typescript") {
    const plain = await decodeLzo1x(createByteSource(input), { decodedBytes: 3, maxOutputBytes: 3 });
    return { plain, packed: encodeLzo1x(plain, { maxOutputBytes: 7 }) };
  }
  using native = delivery === "raw"
    ? await createWasmNative(await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"))
    : delivery === "inline"
    ? await createRawEmbeddedWasmNative(variant)
    : delivery === "gzip-ascii85"
    ? await createAscii85EmbeddedWasmNative(variant)
    : await createEmbeddedWasmNative(variant);
  const plain = native.readLzoBlock!(input, 3);
  return { plain, packed: native.writeLzoBlock!(plain, 7) };
}
