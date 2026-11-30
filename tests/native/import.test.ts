import { describe, it } from "node:test";
import { expect } from "@std/expect";

describe("native entry points", () => {
  it("load nothing and start no work at import", async () => {
    const before = Object.keys(globalThis).sort();
    const fetch = globalThis.fetch;
    let fetched = 0;
    globalThis.fetch = (() => {
      fetched++;
      throw new Error("An import fetched.");
    }) as typeof globalThis.fetch;
    try {
      await import("../../src/native/mod.ts");
      await import("../../src/native/wasm.ts");
      await import("../../src/native/node.ts");
      await import("../../src/native/ffi.ts");
    } finally {
      globalThis.fetch = fetch;
    }
    expect(fetched).toBe(0);
    expect(Object.keys(globalThis).sort()).toEqual(before);
  });
});
