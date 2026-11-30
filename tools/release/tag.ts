/**
 * Tag the published revision and create its GitHub release: `mise run release:tag`.
 *
 * The tag is `v<version>` from `package.json`. The release notes are that version's section of `CHANGELOG.md`. An
 * existing release is left as it is. Needs `GH_TOKEN`, `REPOSITORY` (`owner/name`) and `SHA` (the published commit).
 *
 * @module
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";

/** The body of the `## <version>` section of a changelog, without its heading, or `""` when it has none. */
export function notes(changelog: string, version: string): string {
  const section = changelog.split(/^## /mu).find((part) => part.startsWith(version));
  return section ? section.slice(version.length).trim() : "";
}

if (import.meta.main) {
  const repository = process.env.REPOSITORY ?? "";
  const sha = process.env.SHA ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repository)) throw new Error("REPOSITORY must be owner/name.");
  if (!/^[0-9a-f]{40}$/u.test(sha)) throw new Error("SHA must be a full commit SHA.");
  const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
  const tag = `v${version}`;
  try {
    execFileSync("gh", ["release", "view", tag, "--repo", repository], { stdio: "ignore" });
    console.log(`${tag} already has a release.`);
  } catch {
    const text = notes(readFileSync("CHANGELOG.md", "utf8"), version) || `Release ${tag}`;
    execFileSync("gh", [
      "release",
      "create",
      tag,
      "--repo",
      repository,
      "--target",
      sha,
      "--title",
      tag,
      "--notes",
      text,
    ], {
      stdio: "inherit",
    });
  }
}
