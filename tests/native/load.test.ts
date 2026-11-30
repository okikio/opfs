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
    using loaded = await loadNative({ addon: "@okikio/opfs-native-missing", wasm: await wasm() });
    expect(loaded.backend).toBe("wasm");
    expect(loaded.skipped).toHaveLength(1);
    expect(loaded.skipped[0]).toMatchObject({ backend: "node", kind: "unavailable" });
    expect(loaded.native.crc32!(input)).toBe(crc32(input));
  });

  it("gives the TypeScript kernels when every faster backend is turned off", async () => {
    using loaded = await loadNative({ backends: [] });
    expect(loaded.native).toBe(pure);
    expect(loaded.skipped.map(({ backend, kind }) => `${backend} ${kind}`)).toEqual(["node disabled", "wasm disabled"]);
  });

  it("gives the TypeScript kernels when the Wasm module cannot compile", async () => {
    using loaded = await loadNative({ backends: ["wasm"], wasm: Uint8Array.of(0, 1, 2, 3) });
    expect(loaded.backend).toBe("pure");
    expect(loaded.skipped.at(-1)).toMatchObject({ backend: "wasm", kind: "unavailable" });
  });

  it("skips the Wasm module when there is no installed package to read it from", async () => {
    using loaded = await loadNative({ backends: ["wasm"] });
    expect(loaded.backend).toBe("pure");
    expect(loaded.skipped.at(-1)).toMatchObject({ backend: "wasm", kind: "unavailable" });
  });

  it("throws when the signal is already aborted", async () => {
    await expect(loadNative({ signal: AbortSignal.abort(new Error("stop")) })).rejects.toThrow("stop");
  });
});
