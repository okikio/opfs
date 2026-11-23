/**
 * Keep the package's two manifests on one version.
 *
 * `package.json` owns the version: Sampo writes it from the pending changesets. `deno.jsonc` is the JSR
 * manifest and must carry the same name and version, or JSR and npm would publish different releases from
 * one revision. `check` (the default) fails on any difference; `--write` copies the version into `deno.jsonc`,
 * changing only that one value so the file's formatting stays as authored.
 *
 * @module
 */
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Compare the two manifests and return the package version. With `write`, copy a differing version from
 * `package.json` into `deno.jsonc` instead of failing; a differing name always fails.
 */
export function syncVersion(base = root, { write = false }: { readonly write?: boolean } = {}): string {
  const npm = JSON.parse(readFileSync(`${base}/package.json`, "utf8")) as { name: string; version: string };
  const text = readFileSync(`${base}/deno.jsonc`, "utf8");
  const deno = JSON.parse(text) as { name: string; version: string };
  if (npm.name !== deno.name) throw new Error(`package.json names ${npm.name}, but deno.jsonc names ${deno.name}.`);
  if (npm.version !== deno.version) {
    if (!write) {
      throw new Error(
        `package.json is ${npm.version}, but deno.jsonc is ${deno.version}. Run the release version step.`,
      );
    }
    const updated = text.replace(/("version"\s*:\s*)"[^"]*"/u, `$1${JSON.stringify(npm.version)}`);
    writeFileSync(`${base}/deno.jsonc`, updated);
  }
  return npm.version;
}

if (import.meta.main) {
  const version = syncVersion(root, { write: process.argv.includes("--write") });
  console.log(`package.json and deno.jsonc agree on ${version}.`);
}
