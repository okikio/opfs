import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { crc32 } from "../../src/hash.ts";
import { pure } from "../../src/native/mod.ts";
import { loadNative } from "../../src/native/load.ts";

/** The repository's module; an installed package reads it from `@okikio/opfs/native/opfs.wasm`. */
const wasm = () => readFile(new URL("../../src/native/opfs.wasm", import.meta.url));

const input = new TextEncoder().encode("123456789");

describe("loadNative", () => {
  it("falls back to the Wasm module when the addon is not installed, and says why", async () => {
    const loaded = await loadNative({ addon: "@okikio/opfs-native-missing", wasm: await wasm() });
    try {
      expect(loaded.backend).toBe("wasm");
      expect(loaded.skipped).toHaveLength(1);
      expect(loaded.skipped[0]).toMatchObject({ backend: "node", kind: "unavailable" });
      expect(loaded.native.crc32!(input)).toBe(crc32(input));
    } finally {
      loaded[Symbol.dispose]();
    }
  });

  it("gives the TypeScript kernels when every faster backend is turned off", async () => {
    const loaded = await loadNative({ backends: [] });
    try {
      expect(loaded.native).toBe(pure);
      expect(loaded.skipped.map(({ backend, kind }) => `${backend} ${kind}`)).toEqual([
        "node disabled",
        "wasm disabled",
      ]);
    } finally {
      loaded[Symbol.dispose]();
    }
  });

  it("gives the TypeScript kernels when the Wasm module cannot compile", async () => {
    const loaded = await loadNative({ backends: ["wasm"], wasm: Uint8Array.of(0, 1, 2, 3) });
    try {
      expect(loaded.backend).toBe("pure");
      expect(loaded.skipped.at(-1)).toMatchObject({ backend: "wasm", kind: "unavailable" });
    } finally {
      loaded[Symbol.dispose]();
    }
  });

  it("skips the Wasm module when there is no installed package to read it from", async () => {
    const loaded = await loadNative({ backends: ["wasm"] });
    try {
      expect(loaded.backend).toBe("pure");
      expect(loaded.skipped.at(-1)).toMatchObject({ backend: "wasm", kind: "unavailable" });
    } finally {
      loaded[Symbol.dispose]();
    }
  });

  it("throws when the signal is already aborted", async () => {
    await expect(loadNative({ signal: AbortSignal.abort(new Error("stop")) })).rejects.toThrow("stop");
  });
});
