import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { crc32 } from "../../src/hash.ts";
import { inspectNative, pure, resolveKernels, toHex } from "../../src/native/mod.ts";
import { equivalence } from "./kernels.ts";

describe("native kernel selection", () => {
  it("uses the TypeScript kernels when no native value is given", () => {
    expect(inspectNative()).toEqual({
      crc32: "pure",
      crc64: "pure",
      sha256: "pure",
      lz4: "pure",
      bzip: "pure",
      lzma: "pure",
    });
    expect(resolveKernels(pure).crc32).toBe(crc32);
  });

  it("falls back to TypeScript for each kernel that a native value does not supply", () => {
    const fake = (bytes: Uint8Array, state = 0xffffffff) => crc32(bytes, state);
    const kernels = resolveKernels({ backend: "wasm", crc32: fake });
    expect(kernels.backends).toEqual({
      crc32: "wasm",
      crc64: "pure",
      sha256: "pure",
      lz4: "pure",
      bzip: "pure",
      lzma: "pure",
    });
    expect(kernels.crc32).toBe(fake);
    expect(kernels.createCrc64().hex()).toBe("0000000000000000");
  });

  it("formats bytes as lowercase hex", () => {
    expect(toHex(Uint8Array.of(0, 15, 255))).toBe("000fff");
  });
});

describe("pure TypeScript kernels", () => equivalence(() => pure));
