import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { hostTarget, loader, loaderFiles, loaderManifest, packageName, platformManifest, targets } from "./packages.ts";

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

  it("tells glibc and musl packages apart", () => {
    const alpine = platformManifest(hostTarget("linux", "arm64", "musl")!, "1.2.3");
    expect(alpine).toMatchObject({ name: `${loader}-linux-arm64-musl`, cpu: ["arm64"], libc: ["musl"] });
    expect(platformManifest(hostTarget("linux", "arm64")!, "1.2.3").name).toBe(`${loader}-linux-arm64-gnu`);
  });

  it("names each platform file literally in the loader, and only files that the package ships", () => {
    const files = loaderFiles();
    for (const target of targets) {
      const shipped = platformManifest(target, "1.2.3").files as string[];
      const named = [files["index.cjs"]!, files["sqlite.cjs"]!, files["library.cjs"]!].flatMap((source) =>
        [...source.matchAll(/"(@okikio[^"]+)\/([^"/]+)"/g)].filter(([, name]) => name === packageName(target))
      ).map(([, , file]) => file);
      expect(named.sort()).toEqual([...shipped].sort());
    }
  });

  it("ships every entry that the loader exports", () => {
    const manifest = loaderManifest("1.2.3") as { exports: Record<string, Record<string, string>>; files: string[] };
    for (const path of Object.values(manifest.exports).flatMap(Object.values)) {
      expect(manifest.files).toContain((path as string).slice(2));
    }
    expect(manifest.files).toContain("target.cjs");
  });

  it("has no target for a platform without a prebuilt addon", () => {
    expect(hostTarget("linux", "riscv64")).toBeUndefined();
    expect(hostTarget("freebsd", "x64")).toBeUndefined();
  });
});
