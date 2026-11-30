/**
 * Discover every authored test once, then classify the few that need a particular runtime or external resource.
 *
 * A new `tests/**\/*.test.ts` file runs on Deno, Node.js and Bun with no edit anywhere else. Only a file whose
 * needs differ gets a rule below, and each rule says why. Tests for one subject live in one folder, such as
 * `tests/archive/zip/` or `tests/backend/s3/`. A new provider test (`provider.test.ts` or `*-provider.test.ts`, in any folder) joins
 * the provider family by its name; the few other families are named by path.
 *
 * ```text
 *   tests/**\/*.test.ts ─► classify(path) ─► family ─► runtimes and CI lane
 *   tests/browser/*.spec.ts ─────────────────────────► Playwright (its own config discovers them)
 * ```
 *
 * @module
 */
import { readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** Native test hosts. Browser behavior has its own Playwright task. */
export type RuntimeType = "deno" | "node" | "bun";

/** Why a test needs a particular host. The family decides the runtimes and the CI lane. */
export type FamilyType =
  | "portable"
  | "sqlite"
  | "process"
  | "deno"
  | "kv"
  | "node"
  | "bun"
  | "provider"
  | "netlify"
  | "interop"
  | "native";

/** Operating systems, spelled as `process.platform` reports them. */
const systems = ["linux", "darwin", "win32"] as const;

/** One operating system, spelled as `process.platform` reports it. */
export type PlatformType = (typeof systems)[number];

/** A discovered test file and the reason it is not portable, when it is not. */
export interface TestFileType {
  readonly path: string;
  readonly family: FamilyType;
  readonly reason: string;
  /**
   * Operating systems the test can run on, when it cannot run on all of them. `reason` says why. The suite reports
   * a file it leaves out for this, so the limit is visible in every run instead of a skip inside the test.
   */
  readonly platforms?: readonly PlatformType[];
}

/** The runtimes each family runs on. A family absent from a runtime's list is never run there. */
export const runtimes: Readonly<Record<FamilyType, readonly RuntimeType[]>> = {
  portable: ["deno", "node", "bun"],
  sqlite: ["deno", "node"],
  process: ["deno", "node"],
  deno: ["deno"],
  kv: ["deno"],
  node: ["node"],
  bun: ["bun"],
  provider: ["node"],
  netlify: ["deno"],
  interop: ["deno"],
  native: ["deno", "node", "bun"],
};

/** Folders that never hold authored test programs, or hold inert upstream snapshots. */
const ignored = new Set(["node_modules", ".tmp", ".git", "original", "upstream-raw"]);

/**
 * Families that a test selects with a dotted variant before `.test.ts`, for example `codec.node.test.ts`. Each
 * variant names the one host need that keeps the file out of the portable family.
 */
const variants: Readonly<Record<string, { family: FamilyType; reason: string }>> = {
  provider: { family: "provider", reason: "Starts provider containers with Testcontainers." },
  netlify: {
    family: "netlify",
    reason: "Runs the bundled Netlify candidate against the frozen SDK closure inside Deno.",
  },
  consumer: {
    family: "interop",
    reason: "Compares archives with installed native consumers (7-Zip, bsdtar, unzip).",
  },
  native: {
    family: "native",
    reason: "Loads the built Node-API addon and C ABI library (`mise run build:native`).",
  },
  process: { family: "process", reason: "Signals child process groups, which Bun does not model the same way." },
  kv: { family: "kv", reason: "Needs Deno KV (`--unstable-kv`)." },
  deno: { family: "deno", reason: "Needs Deno's own APIs or permissions." },
  bun: { family: "bun", reason: "Needs Bun's own APIs." },
  node: { family: "node", reason: "Needs Node.js APIs that the other runtimes do not provide in the same form." },
  sqlite: { family: "sqlite", reason: "Needs `node:sqlite`, which Bun does not provide." },
};

/** Stems that select their family on their own: `provider.test.ts`, `consumer.test.ts` and the runtime drivers. */
const stems = ["provider", "consumer", "node", "deno", "bun"];

/**
 * Classify one repository-relative test path from its name. Ordinary tests are portable.
 *
 * The last dotted word before `.test.ts` selects a family from `variants`. A file whose whole stem is a variant
 * selects it too: `provider.test.ts` is a provider test, `consumer.test.ts` compares with native consumers, and
 * `node.test.ts`, `deno.test.ts` and `bun.test.ts` test that runtime's filesystem driver. An operating-system word
 * anywhere in the name limits the file to that system: `runner.linux.node.test.ts` runs on Node.js on Linux only.
 */
export function classify(path: string): TestFileType {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const words = name.replace(/(?:\.test|_test)\.[cm]?[jt]s$/u, "").split(".");
  const platforms = words.filter((word): word is PlatformType => (systems as readonly string[]).includes(word));
  const limit = platforms.length ? { platforms, reason: ` Runs only on ${platforms.join(" and ")}.` } : undefined;
  const last = words.at(-1)!;
  // A whole stem selects only the families whose stem is its subject; `sqlite.test.ts` is a portable driver test.
  const selected = words.length > 1 || stems.includes(last) ? variants[last] : undefined;
  const variant = selected ?? { family: "portable" as const, reason: "Runs unchanged on every runtime." };
  return limit
    ? { path, family: variant.family, reason: variant.reason + limit.reason, platforms: limit.platforms }
    : { path, ...variant };
}

/** True for an authored test program: `*.test.ts`, or Deno's `*_test.ts` spelling. */
function isTest(name: string): boolean {
  return name.endsWith(".test.ts") || name.endsWith("_test.ts");
}

/** Walk `tests/` and `tools/`, returning every test in a stable order. Browser specs are Playwright's to discover. */
export async function discover(root: string): Promise<TestFileType[]> {
  const found: TestFileType[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (ignored.has(entry.name)) continue;
      const full = join(directory, entry.name);
      const path = relative(root, full).split(sep).join("/");
      if (entry.isDirectory()) {
        // Fixture folders are data. A test of a fixture lives beside the code that owns it.
        if (path === "tests/fixtures") continue;
        await visit(full);
      } else if (isTest(entry.name)) {
        found.push(classify(path));
      }
    }
  };
  await visit(join(root, "tests"));
  await visit(join(root, "tools"));
  return found;
}

/** True when a file can run on `platform`. A file with no `platforms` runs everywhere. */
export function runsOn(file: TestFileType, platform: string): boolean {
  return !file.platforms || (file.platforms as readonly string[]).includes(platform);
}

/**
 * The discovered files one runtime runs, optionally narrowed to a set of families and to one operating system.
 * Leave `platform` out to ignore platform limits, for example when listing the full inventory.
 */
export function select(
  files: readonly TestFileType[],
  runtime: RuntimeType,
  families?: readonly FamilyType[],
  platform?: string,
): TestFileType[] {
  return files.filter((file) =>
    runtimes[file.family].includes(runtime) && (!families || families.includes(file.family)) &&
    (platform === undefined || runsOn(file, platform))
  );
}

/**
 * Return shard `index` of `total`, counting from 1. Files are sorted and dealt in turn, so each shard's list is
 * stable across runs and every file runs in exactly one shard.
 */
export function shard<T extends { readonly path: string }>(files: readonly T[], index: number, total: number): T[] {
  if (!Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(index) || index < 1 || index > total) {
    throw new RangeError(`A shard is <index>/<total> with 1 <= index <= total; received ${index}/${total}.`);
  }
  return files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .filter((_, position) => position % total === index - 1);
}
