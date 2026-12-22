/** The installed package resolves the Wasm kernels through its exports map, and the adapter accepts the module. */
import { describe, it } from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createRawEmbeddedWasmNative } from "@okikio/opfs/native/embedded-raw";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { createAscii85EmbeddedWasmNative } from "@okikio/opfs/native/embedded-ascii85";
import { compileEmbeddedSharedWasm } from "@okikio/opfs/native/shared";
import { createWasmNative } from "@okikio/opfs/native/wasm";
import { loadNative } from "@okikio/opfs/native/load";

describe("packed native kernels", () => {
  it("loads the installed Ascii85 payloads without fetching", async () => {
    using native = await createAscii85EmbeddedWasmNative();
    const state = native.crc32(new TextEncoder().encode("123456789"));
    if (((state ^ 0xffffffff) >>> 0) !== 0xcbf43926) throw new Error("Packed Ascii85 Wasm CRC-32 mismatch");
    await compileEmbeddedSharedWasm("scalar", "gzip-ascii85");
  });

  it("resolves @okikio/opfs/native/opfs.wasm and runs CRC-32", async () => {
    if ("Deno" in globalThis) {
      // The consumer test runs Deno without read access; Deno loads a Wasm module as a module import instead.
      const module = await import("@okikio/opfs/native/opfs.wasm");
      if (module.opfs_abi_version() !== 1) throw new Error("Packed Wasm protocol mismatch");
      return;
    }
    const url = import.meta.resolve("@okikio/opfs/native/opfs.wasm");
    const native = await createWasmNative(await readFile(fileURLToPath(url)));
    try {
      const state = native.crc32(new TextEncoder().encode("123456789"));
      if (((state ^ 0xffffffff) >>> 0) !== 0xcbf43926) throw new Error("Packed Wasm CRC-32 mismatch");
    } finally {
      native[Symbol.dispose]();
    }
  });

  it("loads the packaged scalar and SIMD XZ modules without fetching", async () => {
    const simdUrl = import.meta.resolve("@okikio/opfs/native/opfs-simd.wasm");
    const rawProbe = "Deno" in globalThis
      ? (await import("@okikio/opfs/native/opfs-simd.wasm")).opfs_xz_simd()
      : undefined;
    if (rawProbe !== undefined && rawProbe !== 1) throw new Error("Packed SIMD Wasm lost its XZ export");
    const rawEmbedded = await createRawEmbeddedWasmNative("simd");
    try {
      if (!rawEmbedded.xzSimd) throw new Error("Packed raw embedded Wasm lost SIMD");
    } finally {
      rawEmbedded[Symbol.dispose]();
    }
    const scalar = await createEmbeddedWasmNative();
    const simd = await createEmbeddedWasmNative("simd");
    const raw = "Deno" in globalThis ? undefined : await createWasmNative(await readFile(fileURLToPath(simdUrl)));
    try {
      if (scalar.xzSimd || !simd.xzSimd || (raw && !raw.xzSimd)) throw new Error("Packed XZ Wasm variant mismatch");
    } finally {
      scalar[Symbol.dispose]();
      simd[Symbol.dispose]();
      raw?.[Symbol.dispose]();
    }
  });

  it("loads the installed Wasm module when the addon is not installed", async () => {
    const loaded = await loadNative();
    try {
      // Deno runs the consumer tests without read access, so it can only report why it skipped both backends.
      const expected = "Deno" in globalThis ? "pure" : "wasm";
      if (loaded.backend !== expected) throw new Error(`Expected ${expected}, got ${JSON.stringify(loaded)}`);
      if (loaded.skipped[0]?.backend !== "node") throw new Error("The missing addon was not reported");
    } finally {
      loaded[Symbol.dispose]();
    }
  });
});
