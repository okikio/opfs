import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { crc32, Sha256 } from "#src/hash.ts";
import { decodeWasmText } from "#src/native/compressed.ts";
import { createAscii85EmbeddedWasmNative } from "#src/native/embedded-ascii85.ts";
import { compileEmbeddedSharedWasm } from "#src/native/shared.ts";
import { createSharedMemory } from "#src/native/shared/memory.ts";
import { createWasmNative, WASM_ABI_VERSION } from "#src/native/wasm.ts";
import { bytes, equivalence } from "./kernels.ts";

const module = () => readFile(new URL(import.meta.resolve("#src/native/opfs.wasm")));

describe("Wasm kernels", () => {
  equivalence(async () => await createWasmNative(await module()));

  for (const variant of ["scalar", "simd"] as const) {
    it(`loads the ${variant} Ascii85 private and shared artifacts`, async () => {
      const input = Uint8Array.of(0, 1, 255);
      using native = variant === "scalar"
        ? await createAscii85EmbeddedWasmNative()
        : await createAscii85EmbeddedWasmNative(variant);
      expect(native.xzSimd).toBe(variant === "simd");
      expect(native.crc32(input)).toBe(crc32(input));
      const shared = await compileEmbeddedSharedWasm(variant, "gzip-ascii85");
      const { exports } = await WebAssembly.instantiate(shared, { env: { memory: createSharedMemory() } });
      expect((exports.opfs_abi_version as () => number)()).toBe(WASM_ABI_VERSION);
      expect((exports.opfs_xz_simd as () => number)()).toBe(Number(variant === "simd"));
    });
  }

  it("decodes embedded bytes on hosts with and without the native Base64 decoder", () => {
    const text = "AAH/gA==";
    const expected = Uint8Array.of(0, 1, 255, 128);
    const decoded = decodeWasmText(text);
    const original = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");
    let fallback: Uint8Array;
    try {
      Object.defineProperty(Uint8Array, "fromBase64", { configurable: true, value: undefined });
      fallback = decodeWasmText(text);
    } finally {
      if (original) Object.defineProperty(Uint8Array, "fromBase64", original);
      else Reflect.deleteProperty(Uint8Array, "fromBase64");
    }
    expect(decoded).toEqual(expected);
    expect(fallback).toEqual(expected);
    expect(decoded.buffer).not.toBe(fallback.buffer);
  });

  it("accepts bytes, a Response and a compiled module, and imports nothing", async () => {
    const input = await module();
    const compiled = await WebAssembly.compile(input);
    expect(WebAssembly.Module.imports(compiled)).toEqual([]);
    for (const source of [input, new Response(input), compiled]) {
      const native = await createWasmNative(source);
      try {
        expect(native.backend).toBe("wasm");
        expect(native.crc32(Uint8Array.of(1, 2, 3))).toBe(crc32(Uint8Array.of(1, 2, 3)));
      } finally {
        native[Symbol.dispose]();
      }
    }
    expect(WASM_ABI_VERSION).toBe(1);
  });

  it("feeds inputs larger than one module call in parts and keeps results across memory growth", async () => {
    const native = await createWasmNative(await module());
    try {
      const large = bytes(5 * 1024 * 1024 + 3, 11);
      const digest = native.createSha256();
      digest.update(large);
      const oracle = new Sha256();
      oracle.update(large);
      expect(digest.hex()).toBe(oracle.hex());
      expect(native.crc32(large)).toBe(crc32(large));
      for (let round = 0; round < 1000; round++) native.createCrc64().update(bytes(64, round + 1));
    } finally {
      native[Symbol.dispose]();
    }
  });

  it("refuses every call after it is disposed", async () => {
    const native = await createWasmNative(await module());
    const check = native.createCrc64();
    native[Symbol.dispose]();
    native[Symbol.dispose]();
    expect(() => native.crc32(Uint8Array.of(1))).toThrow(TypeError);
    expect(() => check.update(Uint8Array.of(1))).toThrow(TypeError);
    expect(() => native.createSha256()).toThrow(TypeError);
  });
});
