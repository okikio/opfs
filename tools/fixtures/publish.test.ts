import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { missing } from "./publish.ts";

describe("fixtures:publish selection", () => {
  it("selects only manifest files whose hash is not an asset yet, in manifest order", () => {
    const files = { "b/one.bin": { sha256: "11" }, "a/two.bin": { sha256: "22" }, "c/three.bin": { sha256: "33" } };
    expect(missing(files, new Set(["22"]))).toEqual([
      { path: "b/one.bin", sha256: "11" },
      { path: "c/three.bin", sha256: "33" },
    ]);
    expect(missing(files, new Set(["11", "22", "33"]))).toEqual([]);
  });
});
