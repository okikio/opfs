/**
 * Publish the current revision to one registry: `node tools/release/publish.ts --target npm|github|jsr`.
 *
 * npm and GitHub Packages receive the same archive, the one that Quality tested and kept. JSR receives the source for
 * the same commit. Pending changesets stop publication until the version is prepared and merged.
 *
 * GitHub Packages needs `GITHUB_TOKEN` with `packages: write`. It accepts only names in the scope of the repository's
 * owner, so `@okikio/opfs` can go there and the `@opfs/*` packages cannot.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import * as manifest from "./manifest.ts";
import * as sampo from "./sampo.ts";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const name = "@okikio/opfs";

/** The registries that take an npm archive. */
const registries = {
  npm: "https://registry.npmjs.org",
  github: "https://npm.pkg.github.com",
} as const;

/** The part of a registry's package document that this file reads. */
interface PackumentType {
  readonly versions?: Readonly<Record<string, { readonly dist?: { integrity?: string; shasum?: string } }>>;
}

/**
 * Whether `registry` has this version already. A retry may skip it only when the public bytes are the tested bytes, so
 * another archive under the same version is an error.
 *
 * @param token Sent as a bearer token. GitHub Packages needs one, also to read a public package.
 */
export async function published(
  registry: string,
  version: string,
  archive: Uint8Array,
  token?: string,
  request: typeof fetch = fetch,
): Promise<boolean> {
  const response = await request(`${registry}/${encodeURIComponent(name)}`, {
    cache: "no-store",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) return false;
    throw new Error(`${registry} metadata request failed with HTTP ${response.status}.`);
  }
  const { versions } = await response.json() as PackumentType;
  if (!versions || !Object.hasOwn(versions, version)) return false;
  const { integrity, shasum } = versions[version]!.dist ?? {};
  const same = integrity
    ? integrity === "sha512-" + createHash("sha512").update(archive).digest("base64")
    : shasum === createHash("sha1").update(archive).digest("hex");
  if (!same) throw new Error(`${registry} has ${name}@${version} with other bytes than the tested archive.`);
  return true;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { target: { type: "string" }, archive: { type: "string" } } });
  const { target, archive } = values;
  if (target !== "npm" && target !== "github" && target !== "jsr") {
    throw new TypeError("--target is npm, github or jsr.");
  }
  if (sampo.hasChangesets()) throw new Error("Prepare and merge the release version before publishing.");
  const version = manifest.check(root);
  if (target === "jsr") spawn("deno", ["publish", "--frozen"]);
  else {
    if (!archive || !existsSync(archive)) {
      throw new Error("Pass the npm archive retained by Quality with --archive.");
    }
    const token = target === "github" ? process.env.GITHUB_TOKEN : undefined;
    if (target === "github" && !token) throw new Error("GitHub Packages needs GITHUB_TOKEN.");
    const registry = registries[target];
    if (await published(registry, version, readFileSync(archive), token)) {
      console.log(`${registry} has the tested ${name}@${version} archive already.`);
    } else {
      const tag = version.split("+")[0]?.includes("-") ? "beta" : "latest";
      const args = ["publish", archive, "--access", "public", "--tag", tag, "--registry", registry];
      // Only npm can record provenance. It signs in with OIDC, and GitHub Packages with the token of the workflow.
      if (target === "npm") spawn("npm", [...args, "--provenance"]);
      else spawn("npm", args, { env: { [`npm_config_//${new URL(registry).host}/:_authToken`]: token! } });
    }
  }
}
