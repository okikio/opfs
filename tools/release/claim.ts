/**
 * Claim this repository's package names, and let its publish workflow release them without a token.
 *
 * `node tools/release/claim.ts --target npm|jsr [--yes] [name...]`. Without `--yes`, it only shows the plan.
 *
 * Fledgling does the work, with the `fledgling` settings in `package.json`:
 *
 * - `npm` publishes an empty `0.0.0` for each name that does not exist, and adds the trusted publisher. It covers every
 *   name in `include`, and needs `npm login`. Without names, it takes all of them.
 * - `jsr` creates each package and links this repository. It covers `@okikio/opfs` and any name that you add. It needs a
 *   full-access token in `JSR_TOKEN`, and a scope that exists.
 *
 * GitHub Packages needs no claim: the first release creates the package in the scope of the repository's owner.
 *
 * @module
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const fledgling = join(root, "node_modules", "fledgling", "dist", "cli.mjs");

/** The GitHub repository that may publish. */
const repository = "okikio/opfs";

/**
 * Writes an npm workspace with one empty package for each name.
 *
 * `fledgling jsr` takes names only from the packages of a workspace. It skips the root package of a workspace, and this
 * repository's one public package is such a root.
 */
export function writeWorkspace(folder: string, names: readonly string[]): void {
  writeFileSync(join(folder, "package.json"), JSON.stringify({ private: true, workspaces: ["*"] }));
  for (const [index, name] of names.entries()) {
    const member = join(folder, String(index));
    mkdirSync(member);
    writeFileSync(join(member, "package.json"), JSON.stringify({ name }));
  }
}

/** Claims `names` on JSR. The description and the runtimes stay as they are on jsr.io. */
function claimJsr(names: readonly string[], mode: string): void {
  const folder = mkdtempSync(join(tmpdir(), "opfs-claim-"));
  try {
    writeWorkspace(folder, names);
    const args = ["jsr", "--repo", repository, "--skip-manifest", "--skip-metadata", mode];
    spawn(process.execPath, [fledgling, ...args], { cwd: folder });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { target: { type: "string" }, yes: { type: "boolean", default: false } },
  });
  const mode = values.yes ? "--yes" : "--dry-run";
  if (values.target === "npm") {
    spawn(process.execPath, [fledgling, "add", ...(positionals.length ? positionals : ["*"]), mode]);
  } else if (values.target === "jsr") {
    const { name } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name: string };
    claimJsr([...new Set([name, ...positionals])], mode);
  } else throw new TypeError("--target is npm or jsr.");
}
