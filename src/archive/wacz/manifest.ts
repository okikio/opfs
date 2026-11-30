/**
 * `datapackage.json` and `datapackage-digest.json`: what a WACZ lists, and the checks that its files match the list.
 *
 * @module
 */
import { z } from "zod";
import { Sha256 } from "../../hash.ts";
import type { ZipArchive, ZipEntryType } from "../zip/types.ts";
import { hex } from "../../bytes.ts";

/**
 * One file that `datapackage.json` lists: its path in the ZIP, its `sha256:` hash and its size. Verification
 * compares each one with the file's real bytes.
 */
export interface WaczResourceType {
  /** Path inside the ZIP, such as `archive/data.warc.gz`. */
  readonly path: string;
  /** `sha256:<hex>` digest of the file. */
  readonly hash: string;
  /** File size in bytes. */
  readonly bytes: number;
  /** Optional display name. */
  readonly name?: string;
}

/** `datapackage.json`. Unknown fields are kept. */
export interface WaczPackageType {
  /** Always `data-package`, the Frictionless Data profile WACZ builds on. */
  readonly profile: "data-package";
  /** WACZ specification version, such as `1.1.1`. Readers accept any `1.x`. */
  readonly wacz_version: string;
  /** Every file in the ZIP except the two manifests, with its size and sha256. */
  readonly resources: readonly WaczResourceType[];
  /** Collection title, for replay tools to show. */
  readonly title?: string;
  /** Collection description. */
  readonly description?: string;
  /** RFC 3339 time the WACZ was created. */
  readonly created?: string;
  /** RFC 3339 time the WACZ was last changed. */
  readonly modified?: string;
  /** Name and version of the tool that wrote the WACZ. */
  readonly software?: string;
  /** URL of the page a replay tool should open first. */
  readonly mainPageUrl?: string;
  /** RFC 3339 capture time of `mainPageUrl`. */
  readonly mainPageDate?: string;
  /** Other fields, kept as written. */
  readonly [field: string]: unknown;
}

/**
 * The schema of one {@link WaczResourceType} in `datapackage.json`. It keeps unknown fields.
 */
export const WaczResourceSchema: z.ZodType<WaczResourceType> = z.object({
  path: z.string().min(1),
  hash: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  name: z.string().optional(),
}).passthrough() as z.ZodType<WaczResourceType>;

/**
 * The schema of `datapackage.json`, the WACZ manifest. It needs `profile: "data-package"`, a `wacz_version` and
 * the resource list, and it keeps unknown fields.
 */
export const WaczPackageSchema: z.ZodType<WaczPackageType> = z.object({
  profile: z.literal("data-package"),
  wacz_version: z.string(),
  resources: z.array(WaczResourceSchema),
}).passthrough() as z.ZodType<WaczPackageType>;

/**
 * The schema of `datapackage-digest.json`, which holds the hash of `datapackage.json`. It keeps unknown fields,
 * such as a signature.
 */
export const WaczDigestSchema: z.ZodType<{ readonly path: string; readonly hash: string }> = z.object({
  path: z.string(),
  hash: z.string(),
}).passthrough();

/** What {@link checkManifest} needs from an opened WACZ. */
export interface ManifestSource {
  /** The ZIP reader. Its opening limits bound every read. */
  readonly zip: ZipArchive;
  /** Every file entry in the ZIP, without directories. */
  readonly files: readonly ZipEntryType[];
  /** The exact text of `datapackage.json`, which `datapackage-digest.json` hashes. */
  readonly text: string;
  /** `datapackage.json`, parsed. */
  readonly package: WaczPackageType;
  /** Reads a small text file whole, within the WACZ text limit. */
  readText(entry: ZipEntryType): Promise<string>;
}

/**
 * Checks `datapackage-digest.json`, then every listed resource's size and
 * sha256, that every ZIP file is listed, and that WARC files are STORED.
 *
 * Each failure is one sentence in `errors`. Returns the number of resources
 * whose size and sha256 matched. A STORED file is hashed in 1 MiB ranges, so
 * a large WARC is never held whole; a DEFLATED file is read once, because any
 * range of it decodes from its start.
 */
export async function checkManifest(source: ManifestSource, errors: string[]): Promise<number> {
  const find = (name: string): ZipEntryType | undefined => source.files.find((entry) => entry.name === name);
  let count = 0;
  const digestEntry = find("datapackage-digest.json");
  if (digestEntry !== undefined) {
    let value: unknown;
    try {
      value = JSON.parse(await source.readText(digestEntry));
    } catch {
      value = undefined;
    }
    const digest = WaczDigestSchema.safeParse(value);
    const hash = new Sha256();
    hash.update(new TextEncoder().encode(source.text));
    if (!digest.success || digest.data.path !== "datapackage.json") {
      errors.push("datapackage-digest.json does not name datapackage.json.");
    } else if (digest.data.hash !== `sha256:${hex(hash.digest())}`) {
      errors.push("datapackage-digest.json does not match datapackage.json.");
    }
  }
  const listed = new Set<string>();
  for (const resource of source.package.resources) {
    if (listed.has(resource.path)) errors.push(`datapackage.json lists ${resource.path} twice.`);
    listed.add(resource.path);
    const entry = find(resource.path);
    if (entry === undefined) {
      errors.push(`datapackage.json lists ${resource.path}, which is not in the ZIP.`);
      continue;
    }
    if (entry.size !== resource.bytes) errors.push(`${resource.path} size does not match datapackage.json.`);
    if (!/^sha256:[0-9a-f]{64}$/i.test(resource.hash)) {
      errors.push(`${resource.path} hash is not sha256:<hex>.`);
      continue;
    }
    const hash = new Sha256();
    if (entry.method === 0) {
      const chunk = 1024 * 1024;
      for (let offset = 0; offset < entry.size; offset += chunk) {
        const length = Math.min(chunk, entry.size - offset);
        hash.update(
          (await source.zip.read(entry.id, { offset, length, verify: offset + length === entry.size })).bytes,
        );
      }
    } else {
      // A DEFLATED entry decodes from its start for any range, so read it once
      // instead of once per chunk. The ZIP reader's limits still bound the bytes.
      hash.update((await source.zip.read(entry.id, { verify: true })).bytes);
    }
    if (`sha256:${hex(hash.digest())}` !== resource.hash.toLowerCase()) {
      errors.push(`${resource.path} sha256 does not match datapackage.json.`);
    } else if (entry.size === resource.bytes) count++;
  }
  for (const entry of source.files) {
    if (entry.name === "datapackage.json" || entry.name === "datapackage-digest.json") continue;
    if (!listed.has(entry.name)) errors.push(`${entry.name} is in the ZIP but not in datapackage.json.`);
    if (entry.name.startsWith("archive/") && entry.method !== 0) errors.push(`${entry.name} is not STORED.`);
  }
  return count;
}
