/**
 * Cross-field checks of a parsed OCFL 1.1 inventory.
 *
 * The Zod schema checks the shape of each field. This module checks the rules that span fields: the version
 * sequence, the manifest paths, the version states and the fixity blocks. It returns the indexes the archive uses
 * to list and read files.
 *
 * @module
 */
import { assertAtMost } from "../../format/budget.ts";
import { invalid } from "../../format/error.ts";
import type { OcflEntryType, OcflFileType } from "./types.ts";
import type { OcflInventoryType } from "./schema.ts";
import { hex, nonconflicting, pathOf, timestamp } from "./check.ts";

/** Hex digest length of each fixity algorithm the specification names. Other algorithms are not length-checked. */
const fixityLengths = new Map<string, number>([
  ["md5", 32],
  ["sha1", 40],
  ["sha256", 64],
  ["sha512", 128],
  ["blake2b-512", 128],
]);

/** The indexes of a checked inventory. */
export interface IndexType {
  /** Hex length of the inventory's main digest: 64 for SHA-256, 128 for SHA-512. */
  digestLength: number;
  /** The content directory name, `content` unless the inventory names another. */
  directory: string;
  /** Every version name. */
  versionNames: ReadonlySet<string>;
  /** Every manifested content path. */
  physical: ReadonlySet<string>;
  /** The logical files of each version, by version name and then logical path. */
  states: Map<string, Map<string, OcflEntryType>>;
}

/**
 * Check the cross-field rules of `inventory` and build its indexes.
 *
 * `reference` is called once for each path the inventory names, so the caller can count and charge it. `provenance`
 * links manifested paths to the files the caller supplied.
 *
 * @throws FormatError with an `invalid` kind when a rule fails, for example a gap in the version sequence, a
 * manifest digest that no version uses, or a fixity path that is not manifested.
 */
export function checkInventory(
  inventory: OcflInventoryType,
  limits: { versions: number; path: number },
  provenance: ReadonlyMap<string, OcflFileType>,
  reference: (path: string) => void,
): IndexType {
  const digestLength = inventory.digestAlgorithm === "sha256" ? 64 : 128;
  const directory = inventory.contentDirectory ?? "content";
  pathOf(directory, limits.path);
  if (directory.includes("/")) throw invalid("OCFL contentDirectory must be one component.");
  const ordered = orderVersions(inventory, limits.versions);
  const versionNames = new Set(ordered.map((version) => version.name));
  const manifest = new Map<string, readonly string[]>();
  const physical = new Set<string>();
  for (const [digest, paths] of Object.entries(inventory.manifest)) {
    const canonical = hex(digest, digestLength);
    if (manifest.has(canonical)) throw invalid("Case-colliding OCFL manifest digests.");
    if (!paths.length) throw invalid("Empty OCFL manifest copy array.");
    for (const path of paths) {
      reference(path);
      const parts = path.split("/");
      if (!versionNames.has(parts[0]!) || parts[1] !== directory || parts.length < 3) {
        throw invalid("OCFL content path is outside an admitted version content directory.");
      }
      if (physical.has(path)) throw invalid("OCFL physical content paths must be globally unique.");
      physical.add(path);
    }
    manifest.set(canonical, Object.freeze(paths));
  }
  nonconflicting([...physical]);
  const copyRecords = new Map(
    [...manifest].map(([digest, paths]) => [
      digest,
      Object.freeze(
        paths.map((path) => Object.freeze({ path, ...(provenance.has(path) ? { file: provenance.get(path)! } : {}) })),
      ),
    ]),
  );
  const usedDigests = new Set<string>();
  const states = new Map<string, Map<string, OcflEntryType>>();
  for (const { name } of ordered) {
    const version = inventory.versions[name]!;
    timestamp(version.created);
    const entries = new Map<string, OcflEntryType>();
    const stateDigests = new Set<string>();
    for (const [digest, paths] of Object.entries(version.state)) {
      const canonical = hex(digest, digestLength);
      if (stateDigests.has(canonical)) throw invalid("Case-colliding OCFL state digests.");
      stateDigests.add(canonical);
      if (!manifest.has(canonical)) throw invalid("OCFL state refers to an unknown manifest digest.");
      if (!paths.length) throw invalid("Empty OCFL state path array.");
      usedDigests.add(canonical);
      for (const path of paths) {
        reference(path);
        if (entries.has(path)) throw invalid("Duplicate OCFL logical path in version.");
        entries.set(
          path,
          Object.freeze({ version: name, path, digest: canonical, copies: copyRecords.get(canonical)! }),
        );
      }
    }
    nonconflicting([...entries.keys()]);
    states.set(name, entries);
  }
  for (const digest of manifest.keys()) {
    if (!usedDigests.has(digest)) throw invalid("OCFL manifest digest is not used in any version state.");
  }
  checkFixity(inventory, physical, reference);
  return { digestLength, directory, versionNames, physical, states };
}

/**
 * Check the version names and return them in sequence order.
 *
 * The specification's E011 rule forbids a padded sequence from exhausting its leading zero. For example,
 * v0001..v0100 is valid, while v001..v100 crosses the forbidden boundary.
 */
function orderVersions(inventory: OcflInventoryType, maximum: number): { name: string; index: number }[] {
  const versions = Object.keys(inventory.versions);
  assertAtMost(versions.length, maximum, "OCFL versions");
  if (!versions.length) throw invalid("OCFL inventory needs at least one version.");
  const padded = /^v0/.test(inventory.head);
  const width = inventory.head.length;
  const ordered = versions.map((name) => {
    if (
      !/^v[0-9]+$/.test(name) ||
      (padded ? name.length !== width || !name.startsWith("v0") : !/^v[1-9][0-9]*$/.test(name))
    ) throw invalid("Mixed or invalid OCFL version padding.");
    const index = BigInt(name.slice(1));
    if (index < 1n || index > BigInt(versions.length)) {
      throw invalid("OCFL version sequence has gaps or exceeds admitted versions.");
    }
    return { name, index: Number(index) };
  }).sort((a, b) => a.index - b.index);
  for (let i = 0; i < ordered.length; i++) {
    if (ordered[i]!.index !== i + 1) throw invalid("OCFL versions must be continuous.");
  }
  if (ordered.at(-1)!.name !== inventory.head) throw invalid("OCFL head must name the highest version.");
  return ordered;
}

/** Check that each fixity block names each manifested path at most once, with digests of the right length. */
function checkFixity(
  inventory: OcflInventoryType,
  physical: ReadonlySet<string>,
  reference: (path: string) => void,
): void {
  for (const [algorithm, block] of Object.entries(inventory.fixity ?? {})) {
    const seen = new Set<string>();
    const pathsSeen = new Set<string>();
    const length = fixityLengths.get(algorithm);
    for (const [digest, paths] of Object.entries(block)) {
      const canonical = hex(digest, length);
      if (seen.has(canonical)) throw invalid("Case-colliding OCFL fixity digests.");
      seen.add(canonical);
      for (const path of paths) {
        reference(path);
        if (!physical.has(path) || pathsSeen.has(path)) {
          throw invalid("OCFL fixity must refer once to manifested content paths.");
        }
        pathsSeen.add(path);
      }
    }
  }
}

/** Freeze the parsed metadata recursively, so callers cannot change later selection or integrity authority. */
export function freeze(value: unknown): void {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
}
