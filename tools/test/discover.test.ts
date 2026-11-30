import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { classify, select, shard } from "./discover.ts";

describe("test discovery", () => {
  it("classifies by file name so a new test needs no manifest edit", () => {
    const cases: [string, string][] = [
      ["tests/archive/xz.test.ts", "portable"],
      ["tests/backend/gcs/provider.test.ts", "provider"],
      ["tests/provider/object.provider.test.ts", "provider"],
      ["tests/backend/netlify/isolation.netlify.test.ts", "netlify"],
      ["tests/backend/deno-kv/mod.kv.test.ts", "kv"],
      ["tests/backend/d1.sqlite.test.ts", "sqlite"],
      ["tests/backend/node.test.ts", "node"],
      ["tests/dataset/bam/codec.node.test.ts", "node"],
      ["tests/backend/deno-kv/partition.test.ts", "portable"],
      ["tests/archive/zip/consumer.test.ts", "interop"],
      ["tests/bench/harness/run.process.test.ts", "process"],
      ["tests/backend/kafka/metadata.deno.test.ts", "deno"],
    ];
    for (const [path, family] of cases) expect(classify(path).family).toBe(family);
  });
  it("gives every classified test a reason a reader can check", () => {
    expect(classify("tests/backend/gcs/provider.test.ts").reason).toMatch(/Testcontainers/);
  });
  it("leaves a platform-bound test out only on other operating systems", () => {
    const files = [classify("tests/dataset/arrow/runner.linux.node.test.ts"), classify("tests/backend/node.test.ts")];
    expect(files[0]!.platforms).toEqual(["linux"]);
    expect(files[0]!.family).toBe("node");
    expect(files[0]!.reason).toMatch(/only on linux/);
    expect(select(files, "node", undefined, "linux").map((file) => file.path)).toHaveLength(2);
    expect(select(files, "node", undefined, "darwin").map((file) => file.path)).toEqual(["tests/backend/node.test.ts"]);
    expect(select(files, "node").map((file) => file.path)).toHaveLength(2);
  });
  it("splits files into disjoint shards that together cover every file", () => {
    const files = Array.from({ length: 11 }, (_, index) => ({ path: `tests/${index}.test.ts` }));
    const parts = [1, 2, 3].map((index) => shard(files, index, 3).map((file) => file.path));
    expect(parts.flat().sort()).toEqual(files.map((file) => file.path).sort());
    expect(new Set(parts.flat()).size).toBe(files.length);
  });
});
