/**
 * Upload the stored fixtures that the `fixtures` GitHub release does not hold yet:
 * `mise run release:fixtures -- <source commit>`.
 *
 * The manifest (`tests/fixtures/store.json`) names each file by its SHA-256. Each missing file is read from the source
 * commit with `git show`, hashed again, and uploaded with its hash as the asset name. Assets are never deleted, because
 * older commits still name them. Needs `GH_TOKEN` and `REPOSITORY` (`owner/name`).
 *
 * @module
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { read } from "./store.ts";

/** One file of the manifest that the release lacks. */
export interface MissingType {
  readonly path: string;
  readonly sha256: string;
}

/** Manifest entries whose hash is not an asset name yet, in manifest order. */
export function missing(files: Readonly<Record<string, { readonly sha256: string }>>, assets: ReadonlySet<string>) {
  const result: MissingType[] = [];
  for (const [path, entry] of Object.entries(files)) {
    if (!assets.has(entry.sha256)) result.push({ path, sha256: entry.sha256 });
  }
  return result;
}

/** Runs one `gh` command and returns its standard output. */
function gh(args: readonly string[], options: { readonly check?: boolean } = {}): string | undefined {
  try {
    return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  } catch (reason) {
    if (options.check === false) return undefined;
    throw reason;
  }
}

if (import.meta.main) {
  const source = process.argv[2] ?? "";
  const repository = process.env.REPOSITORY ?? "";
  if (!/^[0-9a-f]{7,40}$/u.test(source)) throw new Error("The source must be a commit SHA.");
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repository)) throw new Error("REPOSITORY must be owner/name.");
  if (gh(["release", "view", "fixtures", "--repo", repository], { check: false }) === undefined) {
    gh([
      "release",
      "create",
      "fixtures",
      "--repo",
      repository,
      "--prerelease",
      "--latest=false",
      "--title",
      "Test fixtures",
      "--notes",
      "Content-addressed test fixtures, listed in tests/fixtures/store.json. Do not delete assets: older commits still reference them.",
    ]);
  }
  const listed = gh([
    "release",
    "view",
    "fixtures",
    "--repo",
    repository,
    "--json",
    "assets",
    "--jq",
    ".assets[].name",
  ]);
  const assets = new Set((listed ?? "").split("\n").filter(Boolean));
  const store = await read();
  const folder = mkdtempSync(join(tmpdir(), "opfs-fixtures-"));
  try {
    for (const file of missing(store.files, assets)) {
      const bytes = execFileSync("git", ["show", `${source}:${file.path}`], { maxBuffer: 1024 ** 3 });
      if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
        throw new Error(`${file.path} differs from its manifest entry.`);
      }
      const asset = join(folder, file.sha256);
      writeFileSync(asset, bytes);
      gh(["release", "upload", "fixtures", asset, "--repo", repository]);
      console.log(`uploaded ${file.path} (${file.sha256})`);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
