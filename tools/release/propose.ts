/**
 * Propose the generated release as a pull request: `mise run release:propose`.
 *
 * After `release:version`, commit the changed release files on `release/versions`, push the branch, and open the pull
 * request when none is open. When Sampo changed nothing, do nothing. Needs `GH_TOKEN` and `REPOSITORY` (`owner/name`).
 *
 * @module
 */
import { execFileSync } from "node:child_process";
import process from "node:process";

/** The branch, files and pull request text of a version proposal. */
export const proposal = {
  branch: "release/versions",
  files: [".sampo", "package.json", "deno.jsonc", "CHANGELOG.md"],
  title: "chore(release): prepare the next version",
  body:
    "Sampo consumed the pending changesets and wrote the version and CHANGELOG.md. deno.jsonc carries the same version. Review the changelog, dispatch CI on this branch, then merge. Publication is a separate manual Release operation.",
} as const;

/** Runs one command with inherited output and throws on a nonzero exit. */
function run(program: string, args: readonly string[]): void {
  execFileSync(program, args, { stdio: "inherit" });
}

/** Whether a command exits 0, with its output hidden. */
function succeeds(program: string, args: readonly string[]): boolean {
  try {
    execFileSync(program, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const token = process.env.GH_TOKEN ?? "";
  const repository = process.env.REPOSITORY ?? "";
  if (!token) throw new Error("GH_TOKEN is required.");
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repository)) throw new Error("REPOSITORY must be owner/name.");
  run("git", ["config", "user.name", "github-actions[bot]"]);
  run("git", ["config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com"]);
  run("git", ["switch", "-C", proposal.branch]);
  run("git", ["add", ...proposal.files]);
  if (succeeds("git", ["diff", "--cached", "--quiet"])) {
    console.log("Sampo changed no release file.");
  } else {
    run("git", ["commit", "-m", proposal.title]);
    run("git", ["push", "--force", `https://x-access-token:${token}@github.com/${repository}.git`, proposal.branch]);
    if (!succeeds("gh", ["pr", "view", proposal.branch, "--repo", repository, "--json", "url"])) {
      run("gh", [
        "pr",
        "create",
        "--repo",
        repository,
        "--base",
        "main",
        "--head",
        proposal.branch,
        "--title",
        proposal.title,
        "--body",
        proposal.body,
      ]);
    }
  }
}
