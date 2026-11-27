/**
 * Type-check tracked repository TypeScript programs in their target environments.
 *
 * Deno checks the repository with `deno.jsonc`'s compiler options, which include the DOM and Deno namespaces.
 * Files that load Bun's type definitions are checked in a second `deno check` call: Bun's globals redeclare
 * `URL`, `fetch` and others, and checking them together with everything else reports false errors in files
 * that never run on Bun. A file joins the Bun group by importing `bun-types` or a `bun:` module, so a new
 * Bun benchmark needs no edit here.
 *
 * A folder with its own `deno.json` (the npm build tool, for example) is checked with that configuration, since
 * its import map is not the package's. Copied guidance owns its examples and configurations upstream, so the
 * four maintained guidance folders under `.agents/` are inert here. Local agent validation remains checked.
 *
 * The browser and worker type contracts use the same root `tsconfig.json` with isolated ambient libraries.
 *
 * @module
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** Upstream snapshots, copied guidance and generated declarations are data, not repository programs. */
const inert = [
  /^tests\/upstream\/original\//u,
  /^\.agents\/(?:guides|references|skills|handbook)\//u,
  /\.d\.ts$/u,
];

/** Matches a file that loads Bun's type definitions. */
const bun = /["'](?:@types\/bun|bun-types|bun:[a-z]+)["']/u;

/** Files to check together, and the Deno configuration they use (`undefined` means the root `deno.jsonc`). */
export interface GroupType {
  readonly config?: string;
  readonly bun: boolean;
  readonly files: string[];
}

/** Paths tracked by Git, including staged additions, that match `patterns`. */
const list = (base: string, ...patterns: string[]) =>
  execFileSync("git", ["-C", base, "ls-files", "-z", "--", ...patterns], { encoding: "utf8" }).split("\0")
    .filter(Boolean);

/** Tracked repository programs, grouped by their owned Deno configuration and whether they load Bun's types. */
export function groupFiles(base = root): GroupType[] {
  const configs = list(base, "*/deno.json", "*/deno.jsonc")
    .filter((file) => !inert.some((pattern) => pattern.test(file)))
    .map((file) => file.slice(0, file.lastIndexOf("/") + 1));
  const result = new Map<string, GroupType>();
  for (const file of list(base, "*.ts", "*.mts")) {
    if (inert.some((pattern) => pattern.test(file))) continue;
    const folder = configs.find((prefix) => file.startsWith(prefix));
    const config = folder && list(base, `${folder}deno.json`).length
      ? `${folder}deno.json`
      : folder && `${folder}deno.jsonc`;
    const usesBun = bun.test(readFileSync(`${base}/${file}`, "utf8"));
    const key = `${config ?? ""}|${usesBun}`;
    const group = result.get(key) ?? { ...(config ? { config } : {}), bun: usesBun, files: [] };
    group.files.push(file);
    result.set(key, group);
  }
  return [...result.values()];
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
    ...groupFiles().map((group) =>
      passes("deno", [
        "check",
        "--quiet",
        // A nested configuration has no lockfile of its own; `--no-lock` keeps the check from writing one.
        ...(group.config ? ["--config", group.config, "--no-lock"] : ["--frozen", "--unstable-kv"]),
        ...group.files,
      ])
    ),
    browser("tests/browser/opfs-types.ts", "tests/browser/fixtures/app.ts"),
    browser("tests/browser/fixtures/opfs-worker-types.ts"),
  ];
  process.exitCode = results.every(Boolean) ? 0 : 1;
}
