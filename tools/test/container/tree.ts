/**
 * The private host copy of container inputs: which names are never admitted,
 * the identity-guarded temporary root, and the tree copy that keeps aliases
 * inside admitted trees. `staging.ts` composes these into one admission.
 *
 * @module
 */
import process from "node:process";
import { constants, createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, rm, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { locate } from "./verify.ts";
import type { BigIntStats } from "node:fs";

/** Outputs and repository administration are never admitted, even if tracked accidentally. */
export const omitted = new Set([
  ".git",
  ".hg",
  ".svn",
  ".tmp",
  ".release",
  ".agents",
  ".coverage",
  "coverage",
  "dist",
  "build",
  "output",
  "outputs",
  "reports",
  "artifacts",
  "test-results",
  "playwright-report",
  "blob-report",
]);

/** Installed dist/build trees are runtime inputs, unlike checkout outputs. */
export const administration = new Set([".git", ".hg", ".svn", ".tmp", ".release", ".agents", ".coverage"]);

/** Hashes one file at a time with bounded buffers rather than retaining dependency bytes. */
export async function digest(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path, { highWaterMark: 64 * 1024 })) hash.update(bytes);
  return hash.digest("hex");
}

/**
 * Captures private-root authority before callers can use its paths.
 *
 * Cleanup never restores permissions or enumerates borrowed descendants. Host
 * staging stays owner-writable; Linux permissions belong to archive admission.
 * Canonical root and ancestor identity reject moved/replaced roots and parent
 * aliases before native recursive removal. Native file IDs are compared where
 * observable; Windows metadata never becomes a POSIX ownership claim. These
 * observations do not provide an atomic hostile concurrent-filesystem boundary.
 */
export async function own(directory: string) {
  const original = resolve(directory);
  if (!(await lstat(original)).isDirectory() || (await lstat(original)).isSymbolicLink()) {
    throw new Error("Private container staging must be a physical directory.");
  }
  const canonical = await locate(original);
  const observations: [string, ReturnType<typeof identity>][] = [];
  const identity = (info: BigIntStats) => ({
    directory: info.isDirectory(),
    alias: info.isSymbolicLink(),
    dev: process.platform === "win32" && info.ino <= 0n ? null : String(info.dev),
    ino: process.platform === "win32" && info.ino <= 0n ? null : String(info.ino),
    uid: process.platform === "win32" ? null : String(info.uid),
    gid: process.platform === "win32" ? null : String(info.gid),
  });
  for (let path = canonical;; path = dirname(path)) {
    const info = await lstat(path, { bigint: true });
    if (process.platform !== "win32" && (info.ino <= 0n || info.dev < 0n)) {
      throw new Error(`Private staging native identity is unavailable: ${path}`);
    }
    const observed = identity(info);
    if (!observed.directory || observed.alias) throw new Error("Private staging ancestor is not physical.");
    observations.push([path, observed]);
    if (dirname(path) === path) break;
  }
  const verify = async () => {
    const root = await lstat(original);
    const actualRoot = { directory: root.isDirectory(), alias: root.isSymbolicLink() };
    if (!actualRoot.directory || actualRoot.alias) {
      throw new Error("Private container root or parent alias changed.", {
        cause: { path: original, expected: { directory: true, alias: false }, actual: actualRoot },
      });
    }
    const actualCanonical = await locate(original);
    if (actualCanonical !== canonical) {
      throw new Error("Private container canonical root changed.", {
        cause: { path: original, expectedCanonical: canonical, actualCanonical },
      });
    }
    for (const [path, observed] of observations) {
      const actual = identity(await lstat(path, { bigint: true }));
      if (JSON.stringify(actual) !== JSON.stringify(observed)) {
        throw new Error(`Private container root or ancestor identity changed: ${path}`, {
          cause: { path, expected: observed, actual },
        });
      }
      const actualCanonical = await locate(path);
      if (actualCanonical !== path) {
        throw new Error(`Private container canonical ancestor changed: ${path}`, {
          cause: { path, expectedCanonical: path, actualCanonical },
        });
      }
    }
  };
  await verify();
  let closing: Promise<void> | undefined;
  return {
    directory: canonical,
    identity: { original, canonical, observations },
    verify,
    close: () =>
      closing ??= (async () => {
        await verify();
        // rm removes leaf aliases rather than recursively acquiring their targets.
        // No chmod traversal is needed for the owner-writable private host copy.
        await rm(canonical, { recursive: true });
      })(),
  };
}

/** True only for physical descendants; lexical prefix matches cannot admit a sibling directory. */
export function inside(root: string, path: string): boolean {
  const name = relative(root, path);
  return name === "" || (!isAbsolute(name) && name !== ".." && !name.startsWith(`..${sep}`));
}

/**
 * Copies a tree serially, preserving observed POSIX executable bits and contained aliases.
 *
 * Real files use copyFile, never a shared hard link. Alias targets must resolve
 * within an admitted mapping; absolute installed aliases become relative links
 * into the owned copy. Windows host modes are not permission authority.
 * Special files and escaped/broken/cyclic aliases reject.
 * Physical directories are reinspected, so an alias is never recursively followed.
 */
export async function copy(
  source: string,
  target: string,
  mappings: readonly (readonly [string, string])[],
  selected?: ReadonlySet<string>,
  signal?: AbortSignal,
  excluded: ReadonlySet<string> = omitted,
): Promise<void> {
  signal?.throwIfAborted();
  const info = await lstat(source);
  if (info.isSymbolicLink()) {
    const resolved = await locate(source);
    const mapping = mappings.filter(([root]) => inside(root, resolved)).sort(([a], [b]) => b.length - a.length)[0];
    if (!mapping) throw new Error(`Container input alias escapes admitted trees: ${source}`);
    const destination = resolve(mapping[1], relative(mapping[0], resolved));
    await mkdir(dirname(target), { recursive: true });
    const directory = (await lstat(resolved)).isDirectory();
    try {
      // Windows junctions avoid directory-symlink privileges. Archive headers
      // later use contained relative Linux aliases, never junction spellings.
      await symlink(
        process.platform === "win32" && directory ? destination : relative(dirname(target), destination),
        target,
        process.platform === "win32" ? directory ? "junction" : "file" : undefined,
      );
    } catch (cause) {
      if (process.platform === "win32" && !directory) {
        throw new Error("Windows container inputs with file aliases require Developer Mode or symlink privilege.", {
          cause,
        });
      }
      throw cause;
    }
  } else if (info.isDirectory()) {
    await mkdir(target, { recursive: true, mode: 0o700 });
    for (const name of (await readdir(source)).sort()) {
      if (excluded.has(name)) continue;
      if (selected && !selected.has(resolve(source, name))) continue;
      await copy(join(source, name), join(target, name), mappings, selected, signal, excluded);
    }
    if (process.platform !== "win32") await chmod(target, 0o700);
  } else if (info.isFile()) {
    await mkdir(dirname(target), { recursive: true });
    await copyFile(source, target, constants.COPYFILE_EXCL);
    await chmod(target, process.platform === "win32" ? 0o600 : info.mode & 0o111 ? 0o700 : 0o600);
  } else throw new Error(`Container input must be a file, directory or contained alias: ${source}`);
}
