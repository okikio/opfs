/** Copies admitted source and installed dependencies without exposing the checkout to Docker. */
import { execFile } from "node:child_process";
import process from "node:process";
import { lstat, mkdir, mkdtemp, readFile, statfs, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { pack } from "./archive.ts";
import { type CatalogType, changes } from "./catalog.ts";
import { administration, copy, digest, inside, omitted, own } from "./tree.ts";
import { catalog, locate } from "./verify.ts";
import type { EntryType } from "./verify.ts";

/** Receives decoded stdout only after successful, bounded native retirement. */
export type RunType = (name: string, args: string[], timeout: number) => Promise<string>;

/** Uses a bounded CLI lifetime; consumers can supply their already-owned cancellation boundary. */
function command(name: string, args: string[], timeout: number): Promise<string> {
  return new Promise<string>((accept, reject) => {
    execFile(name, args, { timeout, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${name} failed: ${stderr}`, { cause: error }));
      else accept(stdout);
    });
  });
}

/** Builds all canonical source parents without enumerating ignored checkout trees. */
async function sourcePaths(root: string, run: RunType): Promise<Set<string>> {
  const output = await run("git", [
    "-c",
    "core.fsmonitor=false",
    "-C",
    root,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ], 30_000);
  const paths = new Set([root]);
  for (const name of output.split("\0").filter(Boolean)) {
    if (isAbsolute(name) || name.split(/[\\/]/u).includes("..")) {
      throw new Error(`Invalid canonical source path: ${name}`);
    }
    if (name.split("/").some((part) => omitted.has(part)) || name.startsWith("node_modules/")) continue;
    let path = resolve(root, name);
    paths.add(path);
    while (path !== root) {
      path = dirname(path);
      paths.add(path);
    }
  }
  for (
    const name of [
      "mod.ts",
      "deno.jsonc",
      "deno.lock",
      "package.json",
      "tools/test/container/verify.ts",
      "tools/test/attest.sh",
      "tools/test/attest.ts",
    ]
  ) {
    if (!paths.has(resolve(root, name))) throw new Error(`Required container source is absent: ${name}`);
    if (!(await lstat(resolve(root, name))).isFile()) {
      throw new Error(`Required container source is not a regular file: ${name}`);
    }
  }
  return paths;
}

/**
 * Owns one complete identity-guarded copy and archive for all lanes in an invocation.
 *
 * Git is consulted only in the ordinary outer checkout. Docker receives no Git
 * directory, host-source bind, hard link or escaped alias. Complete source,
 * dependency and optional manual Deno cache catalogs are compared before copy,
 * after copy and after workloads. Disk work scales with the admitted graph:
 * one copied tree plus an uncompressed archive; no file bytes are buffered whole.
 * Archive creation has a three-minute operational deadline, not a performance budget.
 */
export async function open(
  root = process.cwd(),
  { cache, run = command, signal, temporary = tmpdir() }: {
    cache?: string;
    run?: RunType;
    signal?: AbortSignal;
    temporary?: string;
  } = {},
) {
  signal?.throwIfAborted();
  if ((await lstat(root)).isSymbolicLink()) throw new Error("Container source root cannot be an alias.");
  root = await locate(root);
  const dependency = await locate(join(root, "node_modules"));
  if (dependency !== join(root, "node_modules")) throw new Error("Installed node_modules root cannot be an alias.");
  if (cache) cache = await locate(cache);
  const created = await mkdtemp(join(temporary, "opfs-container-"));
  let ownership;
  try {
    ownership = await own(created);
  } catch (reason) {
    // A created pathname is not sufficient cleanup authority after identity
    // acquisition fails. Retain it for recovery, never guess a borrowed target.
    throw new Error("Private staging cleanup authority could not be acquired.", {
      cause: { created, reason, cleanup: "not attempted without acquired native path authority" },
    });
  }
  const { directory, close } = ownership;
  const tree = join(directory, "tree");
  try {
    await ownership.verify();
    await mkdir(tree, { mode: 0o700 });
    const selected = await sourcePaths(root, run);
    const mappings: [string, string][] = [[root, join(tree, "source")], [
      dependency,
      join(tree, "source/node_modules"),
    ]];
    if (cache) mappings.push([cache, join(tree, "deno-cache")]);
    const roots = ["source", ...(cache ? ["deno-cache"] : [])];
    const host = async (): Promise<CatalogType> => {
      const current = await sourcePaths(root, run);
      const result = await catalog(root, {
        selected: current,
        omit: [...omitted],
        prefix: "source",
        originalModes: true,
        ownership: true,
      });
      Object.assign(
        result,
        await catalog(dependency, {
          omit: [...administration],
          prefix: "source/node_modules",
          originalModes: true,
          ownership: true,
        }),
      );
      if (cache) {
        Object.assign(
          result,
          await catalog(cache, {
            omit: [...administration],
            prefix: "deno-cache",
            originalModes: true,
            ownership: true,
          }),
        );
      }
      const physical = await lstat(root);
      return {
        paths: [...current].map((path) => relative(root, path)).sort(),
        root: process.platform === "win32"
          ? { uid: null, gid: null, mode: null }
          : { uid: physical.uid, gid: physical.gid, mode: physical.mode & 0o777 },
        entries: result,
      };
    };
    const before = await host();
    const hostCatalogSha256 = createHash("sha256").update(JSON.stringify(before)).digest("hex");
    const capacity = await statfs(directory);
    // Account conservatively for copied filesystem blocks, an uncompressed
    // archive and headers. A concurrent disk user can still consume this space.
    const copyBytes = Object.values(before.entries).reduce(
      (sum, entry) => sum + (entry.bytes === undefined ? 0 : Math.ceil(entry.bytes / capacity.bsize) * capacity.bsize),
      0,
    );
    const requiredBytes = 2 * copyBytes + Object.keys(before.entries).length * 4096;
    const availableBytes = capacity.bavail * capacity.bsize;
    if (availableBytes < requiredBytes) {
      throw new Error("Insufficient private temporary disk headroom for container copy and archive.");
    }
    const admitted = new Set(
      Object.keys(before.entries).map((name) => {
        if (name.startsWith("deno-cache")) {
          if (cache === undefined) throw new Error("Catalog includes a cache without its acquired root.");
          return resolve(cache, name.slice("deno-cache".length + 1));
        }
        return resolve(root, name.slice("source".length + 1));
      }),
    );
    // Reserve the separately admitted dependency child before source copying.
    await mkdir(join(tree, "source/node_modules"), { recursive: true });
    await copy(root, join(tree, "source"), mappings, selected, signal);
    await copy(dependency, join(tree, "source/node_modules"), mappings, admitted, signal, administration);
    if (cache) await copy(cache, join(tree, "deno-cache"), mappings, admitted, signal, administration);
    // Copy may expose a missing alias target excluded by the canonical catalog.
    const stage = async () => {
      const result: Record<string, EntryType> = {};
      for (const name of roots) {
        Object.assign(result, await catalog(join(tree, name), { prefix: name, aliases: tree, originalModes: true }));
      }
      return result;
    };
    const staged = await stage();
    // Host observations may be unknown on Windows. The portable declaration
    // is a separate Linux authority, established by its private --admit worker.
    const entries = structuredClone(staged);
    for (const [name, value] of Object.entries(entries)) {
      value.mode = value.kind === "directory"
        ? 0o555
        : value.kind === "link"
        ? 0o777
        : (value.mode ?? 0) & 0o111
        ? 0o555
        : 0o444;
      if (value.kind === "file") value.links = 1;
      if (value.kind === "link") {
        value.target = relative(dirname(join(tree, name)), await locate(join(tree, name))).split(sep).join("/");
      }
    }
    const manifest = { version: 1, roots, entries };
    const manifestBytes = JSON.stringify(manifest);
    await writeFile(join(tree, "manifest.json"), manifestBytes, process.platform === "win32" ? {} : { mode: 0o600 });
    const after = await host();
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      throw new Error("Container inputs changed while being copied.", { cause: changes(before, after) });
    }
    // Files in the copy must match host digests; aliases deliberately have rebased spellings.
    for (const [name, value] of Object.entries(before.entries)) {
      if (value.kind === "file" && entries[name]?.sha256 !== value.sha256) {
        throw new Error(`Copied input bytes differ: ${name}`);
      }
      if (entries[name]?.kind !== value.kind) throw new Error(`Copied input kind differs: ${name}`);
      if (value.kind === "link") {
        if (value.resolved === undefined) throw new Error(`Original alias lacks its acquired target: ${name}`);
        const resolved = value.resolved;
        const mapping = mappings.filter(([base]) => inside(base, resolved))
          .sort(([a], [b]) => b.length - a.length)[0];
        if (!mapping) throw new Error(`Original alias escaped admitted inputs: ${name}`);
        const expected = resolve(mapping[1], relative(mapping[0], resolved));
        if (await locate(join(tree, name)) !== expected) throw new Error(`Copied alias target differs: ${name}`);
      }
    }
    await ownership.verify();
    const archive = join(directory, "inputs.tar");
    const archiveAuthority = await pack(tree, manifest, archive, signal === undefined ? {} : { signal });
    const archiveSha256 = await digest(archive);
    const bytes = Object.values(entries).reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
    const bootstrapHash = (path: string): string => {
      const value = entries[path];
      if (value?.kind !== "file" || typeof value.sha256 !== "string") {
        throw new Error(`Required bootstrap file lacks its admitted byte identity: ${path}`);
      }
      return value.sha256;
    };
    return {
      directory,
      archive,
      archiveSha256,
      manifest,
      receipt: {
        version: 1,
        archiveSha256,
        hostCatalogSha256,
        workerSha256: bootstrapHash("source/tools/test/container/verify.ts"),
        supervisorSha256: bootstrapHash("source/tools/test/attest.sh"),
        handshakeSha256: bootstrapHash("source/tools/test/attest.ts"),
        paths: Object.keys(entries).length,
        fileBytes: bytes,
        diskHeadroom: { requiredBytes, availableBytes, scope: "setup estimate; concurrent disk use is uncontrolled" },
        archiveAuthority,
        hostPlatform: process.platform,
        stagingIdentity: ownership.identity,
        hostProtection: process.platform === "win32"
          ? "byte/alias identity; POSIX metadata unknown"
          : "owner-writable private staging; native identity guarded",
        cacheIncluded: Boolean(cache),
        sourceOwner: before.root,
        transport: "owned archive; no checkout bind or hard links",
        entries,
      },
      async verify() {
        await ownership.verify();
        const current = await host();
        if (JSON.stringify(before) !== JSON.stringify(current)) {
          throw new Error("Outer container source, dependencies or cache changed.", {
            cause: changes(before, current),
          });
        }
        if (JSON.stringify(staged) !== JSON.stringify(await stage())) throw new Error("Owned host copy changed.");
        if (await readFile(join(tree, "manifest.json"), "utf8") !== manifestBytes) {
          throw new Error("Owned manifest changed.");
        }
        if (await digest(archive) !== archiveSha256) throw new Error("Container archive changed.");
        return { status: "unchanged", hostCatalogSha256, archiveSha256 };
      },
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], "Container admission and cleanup failed.", { cause: error });
    }
    throw error;
  }
}
