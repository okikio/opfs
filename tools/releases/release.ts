/**
 * Plan, version and publish releases.
 *
 * `node tools/releases/release.ts --operation <plan|version|publish|verify> [--target npm|jsr|both]`
 *
 * Sampo owns release intent: each change adds a Markdown changeset under `.sampo/changesets/` (run
 * `node_modules/.bin/sampo add`). The operations are:
 *
 * - `plan` previews the next version and changelog without writing anything. Pull requests run it.
 * - `version` consumes the changesets into `package.json` and `CHANGELOG.md`, then copies the version into
 *   `deno.jsonc`. The Release workflow commits the result to a `release/versions` pull request.
 * - `publish` publishes the current revision to one registry. npm receives the tarball that `tools/npm/pack.ts`
 *   builds at the release version, after `tests/package/verify.ts` checks it from a clean consumer; JSR
 *   receives the source. A registry that already has this
 *   version is skipped, so a partial failure can be retried at the same revision.
 * - `verify` installs the published version from the public registry in a fresh consumer.
 *
 * Publication refuses pending changesets: the version must already be prepared and merged.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { syncVersion } from "./versions.ts";
import { spawn } from "../workspace/spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** An existing npm version is reusable only when its public integrity matches the admitted archive. */
async function npmPublished(version: string, archive: string): Promise<boolean> {
  const name = encodeURIComponent("@okikio/opfs");
  const response = await fetch(`https://registry.npmjs.org/${name}/${version}`, {
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) {
    await response.body?.cancel();
    return false;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`npm metadata request failed with HTTP ${response.status}.`);
  }
  const metadata = await response.json() as { dist?: { integrity?: string } };
  const integrity = "sha512-" + createHash("sha512").update(readFileSync(archive)).digest("base64");
  if (metadata.dist?.integrity !== integrity) {
    throw new Error(`The public npm archive for @okikio/opfs@${version} differs from the tested archive.`);
  }
  return true;
}

/** True when `.sampo/changesets/` holds at least one changeset that Sampo has not released yet. */
const hasChangesets = () =>
  existsSync(`${root}/.sampo/changesets`) &&
  readdirSync(`${root}/.sampo/changesets`).some((name) => name.endsWith(".md"));

/** Sampo from the locked npm dev dependencies, so local and CI releases use one version. */
const sampo = `${root}/node_modules/.bin/sampo`;

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      operation: { type: "string", default: "plan" },
      target: { type: "string", default: "both" },
      archive: { type: "string" },
    },
  });
  const targets = values.target === "both" ? ["npm", "jsr"] : [values.target];
  if (!targets.every((target) => target === "npm" || target === "jsr")) {
    throw new TypeError("--target is npm, jsr or both.");
  }
  switch (values.operation) {
    case "plan":
      syncVersion(root);
      if (!hasChangesets()) console.log("No pending changesets. The version is unchanged.");
      // Stacked pull requests target the branch below them; every stack lands on main.
      else spawn(sampo, ["release", "--dry-run"], { env: { SAMPO_RELEASE_BRANCH: "main" } });
      break;
    case "version":
      if (!hasChangesets()) {
        console.log("No pending changesets.");
        break;
      }
      spawn(sampo, ["release"]);
      syncVersion(root, { write: true });
      spawn("deno", ["fmt", "CHANGELOG.md"]);
      break;
    case "publish": {
      if (hasChangesets()) {
        throw new Error("Prepare and merge the release version before publishing pending changesets.");
      }
      const version = syncVersion(root);
      for (const target of targets) {
        if (target === "npm") {
          const archive = values.archive;
          if (!archive || !existsSync(archive)) {
            throw new Error("Pass the npm archive retained by Quality with --archive.");
          }
          if (await npmPublished(version, archive)) {
            console.log(`The tested @okikio/opfs@${version} archive is already on npm.`);
            continue;
          }
          const tag = version.split("+")[0]?.includes("-") ? "beta" : "latest";
          spawn("npm", ["publish", archive, "--provenance", "--access", "public", "--tag", tag]);
        } else {
          spawn("deno", ["publish", "--frozen"]);
        }
      }
      break;
    }
    case "verify":
      spawn("deno", ["run", "-A", "tools/releases/consumer.ts", values.target]);
      break;
    default:
      throw new TypeError("--operation is plan, version, publish or verify.");
  }
}
