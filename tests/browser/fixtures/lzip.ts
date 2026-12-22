/** Select an installed-style Wasm delivery before calling the same archive API in a page or Worker. @module */
import { readLzipBuffered, writeLzip } from "#src/archive/lzip/mod.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";
import { createByteSource } from "#src/source.ts";

export interface LzipDeliveryType {
  readonly variant: WasmVariantType | "typescript";
  readonly delivery: "raw" | "inline" | "gzip";
}

export async function openLzipNative({ variant, delivery }: LzipDeliveryType) {
  return variant === "typescript" ? undefined : delivery === "raw"
    ? await createWasmNative(
      await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"),
    )
    : delivery === "inline"
    ? await createRawEmbeddedWasmNative(variant)
    : await createEmbeddedWasmNative(variant);
}

export async function decodeLzip(input: Uint8Array, profile: LzipDeliveryType): Promise<Uint8Array<ArrayBuffer>> {
  using native = await openLzipNative(profile);
  if (native && !native.readLzipMember) throw new TypeError("Missing Lzip kernel in the Wasm artifact.");
  const bytes = await readLzipBuffered(input, { ...(native ? { native } : {}), maxOutputBytes: 47 });
  return new Uint8Array(bytes);
}

export async function encodeLzip(input: Uint8Array, profile: LzipDeliveryType): Promise<Uint8Array<ArrayBuffer>> {
  using native = await openLzipNative(profile);
  if (native && !native.writeLzipMember) throw new TypeError("Missing Lzip writer in the Wasm artifact.");
  const packets = await Array.fromAsync(
    writeLzip(createByteSource(input), { ...(native ? { native } : {}), maxOutputBytes: 39 }),
  );
  if (packets.length !== 1) throw new TypeError("The browser fixture requires one Lzip member.");
  return packets[0]!;
}
