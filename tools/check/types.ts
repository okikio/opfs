/**
 * Type-check tracked TypeScript files and prove browser and worker OPFS contracts.
 *
 * Deno checks the repository with `deno.jsonc`'s compiler options, which include the DOM and Deno namespaces.
 * Files that load Bun's type definitions are checked in a second `deno check` call: Bun's globals redeclare
 * `URL`, `fetch` and others, and checking them together with everything else reports false errors in files
 * that never run on Bun. A file joins the Bun group by importing `@types/bun` or a `bun:` module, so a new
 * Bun benchmark needs no edit here.
 *
 * Workspace members share the root lockfile. Standalone configurations own separate compiler groups.
 *
 * TypeScript itself then checks the browser and worker projects (`tsconfig.opfs-dom.json` and
 * `tsconfig.opfs-worker.json`), which pin the exact DOM and worker library sets the OPFS driver supports.
 *
 * @module
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** Inert copies of upstream sources and generated declarations are data, not programs to check. */
const inert = [/^tests\/upstream\/original\//u, /\.d\.ts$/u];

/** Matches a file that loads Bun's type definitions. */
const bun = /["'](?:@types\/bun|bun:[a-z]+)["']/u;

/** Tracked TypeScript files grouped by whether they load Bun's conflicting globals. */
function groupFiles(): string[][] {
  const files = execFileSync("git", ["-C", root, "ls-files", "-z", "--", "*.ts", "*.mts"], { encoding: "utf8" })
    .split("\0").filter(Boolean);
  const standard: string[] = [];
  const bunFiles: string[] = [];
  for (const file of files) {
    if (inert.some((pattern) => pattern.test(file))) continue;
    (bun.test(readFileSync(`${root}/${file}`, "utf8")) ? bunFiles : standard).push(file);
  }
  return [standard, bunFiles].filter((files) => files.length > 0);
}

/** Share compiler options while keeping Node, Window and Worker ambient types out of each other's checks. */
function browser(...files: string[]): boolean {
  const { compilerOptions }: { compilerOptions: Record<string, string | boolean | string[]> } = JSON.parse(
    readFileSync(`${root}/tsconfig.json`, "utf8"),
  );
  const options = Object.entries({ ...compilerOptions, lib: ["esnext"], types: [] })
    .flatMap(([name, value]) => [`--${name}`, Array.isArray(value) ? value.join(",") : String(value)]);
  return passes("node", ["node_modules/typescript/bin/tsc", "--ignoreConfig", ...options, ...files]);
}

/** Run one checker and report whether it passed, so every group still runs after one fails. */
function passes(program: string, args: readonly string[]): boolean {
  try {
    spawn(program, args);
    return true;
  } catch (reason) {
    console.error((reason as Error).message);
    return false;
  }
}

if (import.meta.main) {
  const results = [
    ...groupFiles().map((files) => passes("deno", ["check", "--quiet", "--frozen", "--unstable-kv", ...files])),
    browser("tests/browser/opfs-types.ts", "tests/browser/fixtures/app.ts"),
    browser("tests/browser/fixtures/opfs-worker-types.ts"),
  ];
  process.exitCode = results.every(Boolean) ? 0 : 1;
}
