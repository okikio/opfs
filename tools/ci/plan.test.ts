import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { lanes, plan } from "./plan.ts";

const families = new Set(["provider", "interop", "netlify", "native"]);

describe("CI lane plan", () => {
  it("runs only the source checks when a change is prose or planning", () => {
    const result = plan(["docs/archive/xz.md", "planning/storage/groups.md"], families);
    expect(Object.entries(result).filter(([, run]) => run).map(([lane]) => lane)).toEqual(["source"]);
  });
  it("runs every lane except the Rust lanes for a code change outside the kernels", () => {
    const result = plan(["src/archive/xz/mod.ts"], families);
    expect(lanes.filter((lane) => !result[lane])).toEqual(["rust", "native", "silo", "addon"]);
  });
  it("runs the Rust lanes when a crate, the toolchain or an adapter changes", () => {
    for (
      const path of [
        "crates/core/src/lib.rs",
        "Cargo.lock",
        "rust-toolchain.toml",
        "src/native/wasm.ts",
        "src/backend/sqlite/engine/wasm.ts",
      ]
    ) {
      const result = plan([path], families);
      expect([result.rust, result.native]).toEqual([true, true]);
    }
    expect(plan(["crates/core/src/lib.rs"], new Set()).native).toBe(false);
  });
  it("checks Silo when the S3 client or the live fixture changes", () => {
    expect(plan(["src/backend/s3/client.ts"], families).silo).toBe(true);
    expect(plan(["tests/backend/s3/silo.ts"], families).silo).toBe(true);
  });
  it("never selects a lane whose test family does not exist at this revision", () => {
    const result = plan(["src/archive/xz/mod.ts"], new Set());
    expect([result.providers, result.interop, result.netlify]).toEqual([false, false, false]);
    expect(result.runtimes).toBe(true);
  });
  it("runs every code lane for a full plan even with no changed paths", () => {
    const result = plan([], families, { full: true });
    expect(lanes.every((lane) => result[lane])).toBe(true);
  });
});
