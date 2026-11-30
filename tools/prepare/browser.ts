/**
 * Install the pinned Playwright browsers and their Ubuntu system packages: `mise run prepare:browser [engines...]`.
 *
 * The default engines are the ones the browser tests use: chromium, firefox and webkit. The program uses the test
 * runner's own CLI (`node_modules/@playwright/test/cli.js`), because `node_modules/playwright` can be another
 * version whose browser builds would not match the ones `@playwright/test` launches.
 *
 * `OPFS_PLAYWRIGHT_APT` names a folder of Ubuntu `.deb` files that CI caches (`.github/actions/cache/playwright`).
 * Without it, or off apt-based Linux, Playwright installs its system packages itself.
 *
 * - **Hit.** The folder holds every package apt downloaded last time. dpkg installs them all in one call, so they can
 *   depend on each other, with no package lists or mirror. `apt-get install --no-download` is not enough: the runner
 *   image ships without package lists, so apt cannot resolve the local files. A local `.deb` has no signature to
 *   check, so CI writes this cache only from trusted refs. A dry run then proves that nothing is missing.
 * - **Miss**, or the cached files no longer fit the runner image. apt installs normally but downloads into the cache
 *   folder, because the runner deletes `.deb` files from `/var/cache/apt/archives` after it installs them. A slow
 *   mirror limits each connection, so the program first fetches the files apt would fetch over 8 connections. apt
 *   still checks every file against the signed index and downloads anything missing or wrong itself.
 *
 * @module
 */
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

/** The result of one command: its exit status and, when captured, its standard output. */
export interface ResultType {
  readonly status: number;
  readonly stdout: string;
}

/**
 * Runs the external commands. `program` is a command name, or `playwright` for the test runner's CLI.
 * With `capture`, standard output is returned instead of shown.
 */
export interface Runner {
  run(
    program: string,
    args: readonly string[],
    options?: { readonly env?: Readonly<Record<string, string>>; readonly capture?: boolean },
  ): ResultType;
}

/** What `prepare()` needs from its host. */
export interface PrepareOptionsType {
  /** The `.deb` cache folder, or `undefined` to let Playwright install the system packages. */
  readonly debs: string | undefined;
  /** Whether this host has apt. */
  readonly apt: boolean;
  readonly runner: Runner;
  /** Mirror base URLs that replace a `mirror+file:` URI. */
  readonly mirrors?: readonly string[];
  /** Downloads one package file. Failures are ignored, because apt downloads anything that is missing. */
  readonly download?: (sources: readonly string[], target: string) => Promise<void>;
  /** The owner to give the cache folder, as `uid:gid`. */
  readonly owner?: string;
  readonly log?: (line: string) => void;
}

/** The package names of a Playwright `install-deps --dry-run` report. */
export function packagesOf(plan: string): string[] {
  return [...plan.matchAll(/^ {2}(\S+)$/gmu)].map((match) => match[1]!);
}

/** The `'uri' name size ...` lines of `apt-get install --print-uris`, as URI and file name. */
export function urisOf(text: string): [uri: string, name: string][] {
  return [...text.matchAll(/^'([^']*)' (\S+) /gmu)].map((match) => [match[1]!, match[2]!]);
}

/** The URLs to try for one apt URI: the URI itself when it is HTTP, otherwise its pool path on each mirror. */
export function sourcesOf(uri: string, mirrors: readonly string[]): string[] {
  if (uri.startsWith("http")) return [uri];
  const pool = uri.indexOf("/pool/");
  if (pool < 0) return [];
  return mirrors.map((base) => `${base.replace(/\/$/u, "")}${uri.slice(pool)}`);
}

/** Runs `task` for each item, with at most `limit` running at a time. */
async function each<Type>(items: readonly Type[], limit: number, task: (item: Type) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await task(items[next++]!);
  });
  await Promise.all(workers);
}

/** The `.deb` files in the folder, or none when it does not exist. */
async function debsIn(folder: string): Promise<string[]> {
  try {
    return (await readdir(folder)).filter((name) => name.endsWith(".deb")).map((name) => join(folder, name));
  } catch {
    return [];
  }
}

/** Installs the browsers and their system packages, and returns the exit status for the task. */
export async function prepare(engines: readonly string[], options: PrepareOptionsType): Promise<number> {
  const { runner, debs } = options;
  const log = options.log ?? console.log;
  const playwright = (...args: string[]) => runner.run("playwright", args).status;
  const planned = () => runner.run("playwright", ["install-deps", "--dry-run", ...engines], { capture: true });
  if (debs === undefined || !options.apt) return playwright("install", "--with-deps", ...engines);

  let repair = false;
  const cached = await debsIn(debs);
  if (cached.length) {
    const installed = runner.run("sudo", ["dpkg", "--install", "--skip-same-version", ...cached], {
      env: { DEBIAN_FRONTEND: "noninteractive" },
      capture: true,
    });
    if (installed.status === 0) {
      if (planned().status === 0) {
        log(`Installed Playwright's Ubuntu packages from ${cached.length} cached files.`);
        return playwright("install", ...engines);
      }
    } else {
      // dpkg can unpack some libraries before it refuses another. Repair that state before apt can plan.
      repair = true;
    }
  }

  await rm(debs, { recursive: true, force: true });
  await mkdir(join(debs, "partial"), { recursive: true });
  const cache = ["-o", `Dir::Cache::Archives=${debs}`, "-o", "APT::Keep-Downloaded-Packages=true"];
  // Translations are not needed to install anything, and they are a sixth of the index download.
  const updated = runner.run("sudo", ["apt-get", "update", "-o", "Acquire::Languages=none"]).status;
  if (updated !== 0) return updated;
  if (repair) {
    const repaired =
      runner.run("sudo", ["apt-get", "install", "--yes", "--fix-broken", "--no-install-recommends", ...cache])
        .status;
    if (repaired !== 0) return repaired;
  }

  // Playwright exits 1 for a valid list of missing packages, but also when apt cannot simulate the install.
  const plan = planned();
  const packages = packagesOf(plan.stdout);
  if (plan.status !== 0) {
    if (plan.status !== 1 || packages.length === 0 || !plan.stdout.startsWith("Missing system dependencies (")) {
      process.stderr.write(plan.stdout);
      return plan.status;
    }
  }
  if (packages.length) {
    const listed = runner.run("apt-get", ["install", "--print-uris", "-qq", "--no-install-recommends", ...packages], {
      capture: true,
    });
    const download = options.download ?? fetchTo;
    await each(urisOf(listed.stdout), 8, async ([uri, name]) => {
      try {
        await download(sourcesOf(uri, options.mirrors ?? []), join(debs, name));
      } catch {
        // apt downloads anything missing or wrong itself.
      }
    });
    log(`Fetched ${(await debsIn(debs)).length} packages over parallel connections.`);
    // --fix-broken also finishes anything that a failed cached install left half-configured.
    const installed = runner.run("sudo", [
      "apt-get",
      "install",
      "--yes",
      "--fix-broken",
      "--no-install-recommends",
      ...cache,
      ...packages,
    ]).status;
    if (installed !== 0) return installed;
  }
  runner.run("sudo", ["rm", "-rf", join(debs, "partial"), join(debs, "lock")]);
  if (options.owner) runner.run("sudo", ["chown", "-R", options.owner, debs]);
  log(`Kept ${(await debsIn(debs)).length} Ubuntu packages for the next run.`);
  // The dry run exits nonzero while anything is still missing; only then let Playwright install it itself.
  if (planned().status !== 0) return playwright("install", "--with-deps", ...engines);
  return playwright("install", ...engines);
}

/** Downloads the first source that works into `target`, through a partial file. */
async function fetchTo(sources: readonly string[], target: string): Promise<void> {
  const partial = join(target, "..", "partial", target.slice(target.lastIndexOf("/") + 1));
  for (const source of sources) {
    try {
      const response = await fetch(source, { signal: AbortSignal.timeout(120_000) });
      if (!response.ok) continue;
      await writeFile(partial, new Uint8Array(await response.arrayBuffer()));
      await rename(partial, target);
      return;
    } catch {
      // Try the next mirror.
    }
  }
  await rm(partial, { force: true });
}

/** Mirror base URLs from GitHub's runner mirror list, or none on another host. */
async function mirrors(): Promise<string[]> {
  try {
    const text = await readFile("/etc/apt/apt-mirrors.txt", "utf8");
    return [...text.matchAll(/^(https?:\/\/\S*)/gmu)].map((match) => match[1]!);
  } catch {
    return [];
  }
}

/** Runs real commands from the repository root. */
const host: Runner = {
  run(program, args, options = {}) {
    const [command, prefix] = program === "playwright"
      ? [process.execPath, ["node_modules/@playwright/test/cli.js"]]
      : [program, []];
    const result = spawnSync(command, [...prefix, ...args], {
      stdio: ["inherit", options.capture ? "pipe" : "inherit", "inherit"],
      encoding: "utf8",
      env: { ...process.env, ...options.env },
    });
    if (result.error) throw result.error;
    return { status: result.status ?? 1, stdout: result.stdout ?? "" };
  },
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  const engines = args.length ? args : ["chromium", "firefox", "webkit"];
  const apt = spawnSync("apt-get", ["--version"], { stdio: "ignore" }).status === 0;
  process.exitCode = await prepare(engines, {
    debs: process.env.OPFS_PLAYWRIGHT_APT || undefined,
    apt,
    runner: host,
    mirrors: await mirrors(),
    ...(process.getuid && process.getgid ? { owner: `${process.getuid()}:${process.getgid()}` } : {}),
  });
}
