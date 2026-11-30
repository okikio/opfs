/**
 * Catalog comparison for container inputs: what changed between two
 * observations of the source, dependency and cache trees.
 *
 * @module
 */
import { createHash } from "node:crypto";
import type { EntryType } from "./verify.ts";

/** Path membership is distinct from each physical entry observation. */
export type CatalogType = {
  paths: string[];
  root: { uid: number | null; gid: number | null; mode: number | null };
  entries: Record<string, EntryType>;
};

/** Retains bounded actual differences while complete catalog digests bind every observed entry. */
export function changes(before: CatalogType, after: CatalogType) {
  const hash = (value: CatalogType) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const scopes = { source: 0, dependencies: 0, cache: 0 };
  const differences: { path: string; scope: string; before: EntryType | null; after: EntryType | null }[] = [];
  let count = 0;
  for (const path of new Set([...Object.keys(before.entries), ...Object.keys(after.entries)])) {
    const previous = before.entries[path], current = after.entries[path];
    if (JSON.stringify(previous) === JSON.stringify(current)) continue;
    const scope = (path === "deno-cache" || path.startsWith("deno-cache/"))
      ? "cache"
      : (path === "source/node_modules" || path.startsWith("source/node_modules/"))
      ? "dependencies"
      : "source";
    scopes[scope]++;
    count++;
    if (differences.length < 32) differences.push({ path, scope, before: previous ?? null, after: current ?? null });
  }
  const previousPaths = new Set(before.paths), currentPaths = new Set(after.paths);
  const added = [...currentPaths].filter((path) => !previousPaths.has(path));
  const removed = [...previousPaths].filter((path) => !currentPaths.has(path));
  return {
    beforeSha256: hash(before),
    afterSha256: hash(after),
    root: { before: before.root, after: after.root },
    sourceMembership: {
      addedCount: added.length,
      removedCount: removed.length,
      added: added.slice(0, 32),
      removed: removed.slice(0, 32),
    },
    changedEntries: count,
    scopes,
    differences,
    omittedDifferences: Math.max(0, count - differences.length),
  };
}
