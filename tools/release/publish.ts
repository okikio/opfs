/**
 * Publish the current revision to one registry: `node tools/release/publish.ts --target npm|jsr`.
 *
 * npm receives the exact archive tested and retained by Quality. JSR receives the source for the same commit.
 * Pending changesets stop publication until the version is prepared and merged.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as manifest from "./manifest.ts";
import * as sampo from "./sampo.ts";
import { spawn } from "../spawn.ts";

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

const { values } = parseArgs({ options: { target: { type: "string" }, archive: { type: "string" } } });
if (values.target !== "npm" && values.target !== "jsr") throw new TypeError("--target is npm or jsr.");
if (sampo.hasChangesets()) throw new Error("Prepare and merge the release version before publishing.");
const version = manifest.check(root);
if (values.target === "jsr") spawn("deno", ["publish", "--frozen"]);
else {
  const archive = values.archive;
  if (!archive || !existsSync(archive)) {
    throw new Error("Pass the npm archive retained by Quality with --archive.");
  }
  if (await npmPublished(version, archive)) {
    console.log(`The tested @okikio/opfs@${version} archive is already on npm.`);
  } else {
    const tag = version.split("+")[0]?.includes("-") ? "beta" : "latest";
    spawn("npm", ["publish", archive, "--provenance", "--access", "public", "--tag", tag]);
  }
}
