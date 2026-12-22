/** Run the same raw block exchange in a browser page or dedicated Worker. @module */
import { decodeLzo1x, encodeLzo1x } from "#src/codec/lzo.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";
import { createByteSource } from "#src/source.ts";

export interface LzoProfileType {
  readonly variant: WasmVariantType | "typescript";
  readonly delivery: "raw" | "inline" | "gzip";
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
    : await createEmbeddedWasmNative(variant);
  const plain = native.readLzoBlock!(input, 3);
  return { plain, packed: native.writeLzoBlock!(plain, 7) };
}
