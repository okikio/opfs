import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { packagesOf, prepare, type Runner, sourcesOf, urisOf } from "./browser.ts";

/** Package-state transitions and failures that the fake commands supply. */
interface ScenarioType {
  readonly cached?: boolean;
  readonly partial?: boolean;
  readonly missing?: boolean;
  readonly planStatus?: number;
  readonly repairStatus?: number;
  readonly installStatus?: number;
}

/** Runs `prepare()` with fake apt, dpkg and Playwright commands, and returns the command trace and the cache. */
async function run(scenario: ScenarioType = {}) {
  const root = mkdtempSync(join(tmpdir(), "opfs-browser-prepare-"));
  const cache = join(root, "cache");
  mkdirSync(cache);
  if (scenario.cached) writeFileSync(join(cache, "cached.deb"), "fixture");
  const events: string[] = [];
  const state = { broken: false, installed: false };
  const runner: Runner = {
    run(program, args) {
      const line = [program, ...args].join(" ");
      if (program === "sudo" && args[0] === "dpkg") {
        events.push("dpkg");
        if (scenario.partial) {
          state.broken = true;
          return { status: 100, stdout: "" };
        }
        return { status: 0, stdout: "" };
      }
      if (program === "sudo" && args[0] === "apt-get" && args[1] === "update") {
        events.push("apt:update");
        return { status: 0, stdout: "" };
      }
      if (program === "apt-get" && args.includes("--print-uris")) {
        events.push("apt:uris");
        return { status: 0, stdout: "" };
      }
      if (program === "sudo" && args[0] === "apt-get" && args.includes("libfixture1")) {
        events.push("apt:install");
        if (scenario.installStatus) return { status: scenario.installStatus, stdout: "" };
        state.installed = true;
        writeFileSync(join(cache, "libfixture1.deb"), "fixture");
        return { status: 0, stdout: "" };
      }
      if (program === "sudo" && args[0] === "apt-get" && args.includes("--fix-broken")) {
        events.push("apt:repair");
        if (scenario.repairStatus) return { status: scenario.repairStatus, stdout: "" };
        state.broken = false;
        writeFileSync(join(cache, "repaired.deb"), "fixture");
        return { status: 0, stdout: "" };
      }
      if (program === "sudo" && (args[0] === "rm" || args[0] === "chown")) {
        if (args[0] === "rm") { for (const path of args.slice(2)) rmSync(path, { recursive: true, force: true }); }
        return { status: 0, stdout: "" };
      }
      if (program === "playwright" && args[0] === "install-deps") {
        events.push("plan");
        if (state.broken) return { status: 1, stdout: "Package state still needs repair.\n" };
        if (scenario.planStatus) return { status: scenario.planStatus, stdout: "Package simulation failed.\n" };
        if (scenario.missing && !state.installed) {
          return { status: 1, stdout: "Missing system dependencies (1):\n  libfixture1\n" };
        }
        return { status: 0, stdout: "All system dependencies are installed.\n" };
      }
      if (program === "playwright" && args[0] === "install") {
        events.push(args.includes("--with-deps") ? "browser:fallback" : "browser:install");
        return { status: 0, stdout: "" };
      }
      throw new Error(`Unexpected command: ${line}`);
    },
  };
  try {
    const status = await prepare(["chromium"], { debs: cache, apt: true, runner, log: () => {} });
    return {
      status,
      events,
      cached: existsSync(cache) ? readdirSync(cache).filter((name) => name.endsWith(".deb")).sort() : [],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Playwright Ubuntu package preparation", () => {
  it("uses a complete cached installation without updating package indexes", async () => {
    expect(await run({ cached: true })).toEqual({
      status: 0,
      events: ["dpkg", "plan", "browser:install"],
      cached: ["cached.deb"],
    });
  });

  it("repairs a partial cached installation before asking for the dependency plan", async () => {
    expect(await run({ cached: true, partial: true })).toEqual({
      status: 0,
      events: ["dpkg", "apt:update", "apt:repair", "plan", "plan", "browser:install"],
      cached: ["repaired.deb"],
    });
  });

  it("installs a valid missing-package plan on a cache miss", async () => {
    expect(await run({ missing: true })).toEqual({
      status: 0,
      events: ["apt:update", "plan", "apt:uris", "apt:install", "plan", "browser:install"],
      cached: ["libfixture1.deb"],
    });
  });

  it("propagates a failed simulation instead of treating it as an empty plan", async () => {
    expect(await run({ planStatus: 1 })).toEqual({ status: 1, events: ["apt:update", "plan"], cached: [] });
  });

  it("stops before planning when repair fails", async () => {
    const result = await run({ cached: true, partial: true, repairStatus: 100 });
    expect(result.status).toBe(100);
    expect(result.events).toEqual(["dpkg", "apt:update", "apt:repair"]);
  });

  it("stops before browser installation when the package installation fails", async () => {
    const result = await run({ missing: true, installStatus: 100 });
    expect(result.status).toBe(100);
    expect(result.events).toEqual(["apt:update", "plan", "apt:uris", "apt:install"]);
  });

  it("lets Playwright install everything without a cache folder or apt", async () => {
    const events: string[] = [];
    const runner: Runner = {
      run(program, args) {
        events.push([program, ...args].join(" "));
        return { status: 0, stdout: "" };
      },
    };
    expect(await prepare(["webkit"], { debs: undefined, apt: true, runner })).toBe(0);
    expect(await prepare(["webkit"], { debs: "/unused", apt: false, runner })).toBe(0);
    expect(events).toEqual(["playwright install --with-deps webkit", "playwright install --with-deps webkit"]);
  });
});

describe("apt and Playwright output parsing", () => {
  it("reads package names from a dry-run report", () => {
    expect(packagesOf("Missing system dependencies (2):\n  libone1\n  libtwo2\nOther text\n")).toEqual([
      "libone1",
      "libtwo2",
    ]);
  });

  it("reads URIs and file names from --print-uris and maps mirror-list URIs onto each mirror", () => {
    const text = "'http://archive/pool/main/a/a.deb' a_1_amd64.deb 10 SHA256:00\n" +
      "'mirror+file:/etc/apt/apt-mirrors.txt/pool/main/b/b.deb' b_1_amd64.deb 20 SHA256:11\n";
    expect(urisOf(text)).toEqual([
      ["http://archive/pool/main/a/a.deb", "a_1_amd64.deb"],
      ["mirror+file:/etc/apt/apt-mirrors.txt/pool/main/b/b.deb", "b_1_amd64.deb"],
    ]);
    expect(sourcesOf("http://archive/pool/main/a/a.deb", ["https://m/"])).toEqual(["http://archive/pool/main/a/a.deb"]);
    expect(sourcesOf("mirror+file:/etc/apt/apt-mirrors.txt/pool/main/b/b.deb", ["https://one/", "https://two"]))
      .toEqual([
        "https://one/pool/main/b/b.deb",
        "https://two/pool/main/b/b.deb",
      ]);
  });
});
