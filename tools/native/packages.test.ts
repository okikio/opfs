import { describe, it } from "node:test";
import { expect } from "@std/expect";
import {
  hostTarget,
  loader,
  loaderManifest,
  loaderSource,
  packageName,
  platformManifest,
  targets,
} from "./packages.ts";

describe("addon packages", () => {
  it("lists every platform package as an optional dependency at the library version", () => {
    const manifest = loaderManifest("1.2.3") as { optionalDependencies: Record<string, string> };
    expect(Object.keys(manifest.optionalDependencies).sort()).toEqual(targets.map(packageName).sort());
    expect(new Set(Object.values(manifest.optionalDependencies))).toEqual(new Set(["1.2.3"]));
  });

  it("gives each platform package the os, cpu and libc that npm matches", () => {
    const linux = platformManifest(hostTarget("linux", "x64")!, "1.2.3");
    expect(linux).toMatchObject({ name: `${loader}-linux-x64-gnu`, os: ["linux"], cpu: ["x64"], libc: ["glibc"] });
    const mac = platformManifest(hostTarget("darwin", "arm64")!, "1.2.3");
    expect(mac).toMatchObject({ os: ["darwin"], cpu: ["arm64"] });
    expect("libc" in mac).toBe(false);
  });

  it("names every platform package literally in the loader, and none twice", () => {
    const source = loaderSource();
    for (const target of targets) {
      expect(source.split(`require("${packageName(target)}")`)).toHaveLength(2);
    }
  });

  it("has no target for a platform without a prebuilt addon", () => {
    expect(hostTarget("linux", "riscv64")).toBeUndefined();
    expect(hostTarget("freebsd", "x64")).toBeUndefined();
  });
});
