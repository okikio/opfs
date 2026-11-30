/**
 * Type-check tracked repository TypeScript programs in their target environments.
 *
 * Deno checks the repository with `deno.jsonc`'s compiler options, which include the DOM and Deno namespaces.
 * Files that load Bun's type definitions are checked in a second `deno check` call: Bun's globals redeclare
 * `URL`, `fetch` and others, and checking them together with everything else reports false errors in files
 * that never run on Bun. Bun dependencies are selected from parsed imports, re-exports, import types and literal
 * dynamic imports, or a leading triple-slash type reference. Strings and ordinary comments do not select a host.
 *
 * A folder with its own `deno.json` that is not a workspace member is checked with that configuration, since its
 * import map is not the package's. Workspace members, such as `tools/`, share the root configuration and lock.
 * Copied guidance owns its examples and configurations upstream, so the
 * four maintained guidance folders under `.agents/` are inert here. Local agent validation remains checked.
 * Installed-consumer fixtures under `tests/package/consumer/` belong to `check:package`, whose real compilers
 * resolve the packed artifact in explicit portable, Node and Deno declaration environments.
 *
 * TypeScript itself then checks the one `tsconfig.json` program, which includes the DOM type proofs. A file that names
 * a worker library in a leading `/// <reference lib="webworker" />` declares its own environment. TypeScript checks
 * it alone with the same compiler options and only the `esnext` base library, so the file's references choose the rest
 * and the DOM never enters that program.
 *
 * @module
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { type ESTree, parseSync, Visitor } from "rolldown/utils";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** Paths with another validation owner must not inherit the source repository's ambient declarations. */
const inert = [
  /^tests\/upstream\/original\//u,
  /^tests\/package\/consumer\//u,
  /^\.agents\/(?:guides|references|skills|handbook)\//u,
  /\.d\.ts$/u,
];

/** Module names that load Bun's ambient declarations under this repository's import configuration. */
function bunModule(name: string | undefined): boolean {
  return name === "@types/bun" || name === "bun-types" || name === "bun" || name?.startsWith("bun:") === true;
}

/**
 * Select Bun's compiler environment from dependency syntax, without executing source or interpreting fixture text.
 * Rolldown exposes the existing Oxc parser without Vite's unrelated import-time host probes.
 * Invalid syntax fails with its source path; it cannot silently assign a file to another environment.
 * Computed import expressions do not establish a literal type dependency.
 */
export function usesBunTypes(file: string, source: string): boolean {
  const parsed = parseSync(file, source);
  const failure = parsed.errors[0];
  if (failure !== undefined) throw new SyntaxError(`Cannot classify Bun dependencies in ${file}: ${failure.message}`);
  let found = false;

  /** Only a module-bearing AST node may supply this value; unrelated literals never reach it. */
  function dependency(node: ESTree.Expression | null): void {
    const name = node?.type === "Literal" && typeof node.value === "string"
      ? node.value
      : node?.type === "TemplateLiteral" && node.expressions.length === 0
      ? node.quasis[0]?.value.cooked ?? undefined
      : undefined;
    found ||= bunModule(name);
  }

  new Visitor({
    ImportDeclaration(node) {
      dependency(node.source);
    },
    ExportNamedDeclaration(node) {
      dependency(node.source);
    },
    ExportAllDeclaration(node) {
      dependency(node.source);
    },
    ImportExpression(node) {
      dependency(node.source);
    },
    TSImportType(node) {
      dependency(node.source);
    },
    TSExternalModuleReference(node) {
      dependency(node.expression);
    },
  }).visit(parsed.program);
  if (found) return true;

  // TypeScript admits reference directives only before code; Oxc includes directive prologues in this body.
  const firstCode = parsed.program.body[0]?.start ?? source.length;
  for (const comment of parsed.comments) {
    if (comment.type !== "Line" || comment.start >= firstCode) continue;
    // The parser has already isolated a real line comment. Match a triple-slash reference and its quoted attributes.
    const reference = /^\/\s*<reference((?:\s+[\w-]+\s*=\s*(?:"[^"]*"|'[^']*'))+)\s*\/>/u.exec(comment.value);
    if (reference === null) continue;
    for (const attribute of reference[1]!.matchAll(/([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu)) {
      if (attribute[1] === "types" && bunModule(attribute[2] ?? attribute[3])) return true;
    }
  }
  return false;
}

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

/** Folder prefixes (`tools/`) of the root `deno.json` workspace members. */
function workspace(base: string): string[] {
  let config: { workspace?: readonly string[] } = {};
  try {
    config = JSON.parse(readFileSync(`${base}/deno.json`, "utf8"));
  } catch (reason) {
    if ((reason as { code?: string }).code !== "ENOENT") throw reason;
  }
  return (config.workspace ?? []).map((member) => `${member.replace(/^\.\//u, "").replace(/\/$/u, "")}/`);
}

/** Tracked repository programs, grouped by their owned Deno configuration and whether they load Bun's types. */
export function groupFiles(base = root): GroupType[] {
  // Workspace members share the root configuration and lock, so only other nested configurations form a group.
  const members = workspace(base);
  const configs = list(base, "*/deno.json", "*/deno.jsonc")
    .filter((file) => !inert.some((pattern) => pattern.test(file)))
    .filter((file) => !members.some((member) => file.startsWith(member)))
    .map((file) => file.slice(0, file.lastIndexOf("/") + 1));
  const result = new Map<string, GroupType>();
  for (const file of list(base, "*.ts", "*.mts")) {
    if (inert.some((pattern) => pattern.test(file))) continue;
    const folder = configs.find((prefix) => file.startsWith(prefix));
    const config = folder && list(base, `${folder}deno.json`).length
      ? `${folder}deno.json`
      : folder && `${folder}deno.jsonc`;
    const usesBun = usesBunTypes(file, readFileSync(`${base}/${file}`, "utf8"));
    const key = `${config ?? ""}|${usesBun}`;
    const group = result.get(key) ?? { ...(config ? { config } : {}), bun: usesBun, files: [] };
    group.files.push(file);
    result.set(key, group);
  }
  return [...result.values()];
}

/** Whether leading triple-slash references select a worker library, which makes the file its own environment. */
export function selectsWorker(source: string): boolean {
  for (const line of source.split("\n")) {
    const text = line.trim();
    if (text === "") continue;
    if (!text.startsWith("///")) return false;
    if (/^\/\/\/\s*<reference\s+lib\s*=\s*["']webworker["']\s*\/>/u.test(text)) return true;
  }
  return false;
}

/** Convert `tsconfig.json` compiler options to command-line flags, so a single file reuses the one configuration. */
export function flags(options: Readonly<Record<string, unknown>>): string[] {
  const result: string[] = [];
  for (const [name, value] of Object.entries(options)) {
    if (name === "lib" || name === "types") continue;
    if (typeof value === "boolean") result.push(`--${name}`, String(value));
    else if (typeof value === "string") result.push(`--${name}`, value);
    else if (Array.isArray(value)) result.push(`--${name}`, value.join(","));
  }
  return [...result, "--lib", "esnext", "--types", ""];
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
    passes("node", ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"]),
  ];
  const options = JSON.parse(readFileSync(`${root}/tsconfig.json`, "utf8")).compilerOptions;
  for (const file of list(root, "*.ts")) {
    if (inert.some((pattern) => pattern.test(file))) continue;
    if (!selectsWorker(readFileSync(`${root}/${file}`, "utf8"))) continue;
    results.push(passes("node", ["node_modules/typescript/bin/tsc", "--ignoreConfig", ...flags(options), file]));
  }
  process.exitCode = results.every(Boolean) ? 0 : 1;
}
