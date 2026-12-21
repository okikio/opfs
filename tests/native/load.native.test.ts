import { join } from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { crc32 } from "../../src/hash.ts";
import { loadNative } from "../../src/native/load.ts";

/** `mise run build:native` writes the addon here; CI sets `OPFS_NATIVE_DIR` to the downloaded build. */
const folder = process.env.OPFS_NATIVE_DIR ?? join(process.cwd(), ".tmp", "native");

describe("loadNative with a built addon", () => {
  it("picks the Node-API addon first", async () => {
    const loaded = await loadNative({ addon: join(folder, "opfs.node") });
    try {
      expect(loaded.backend).toBe("node");
      expect(loaded.skipped).toEqual([]);
      const input = new TextEncoder().encode("123456789");
      expect(loaded.native.crc32!(input)).toBe(crc32(input));
    } finally {
      loaded[Symbol.dispose]();
    }
  });
});
