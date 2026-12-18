import { describe, it } from "node:test";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, parse } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { platform } from "node:process";
import { expect } from "@std/expect";
import { changes, copy, open, own, pack } from "../tools/testing/container.ts";
import { locate, verify } from "../tools/testing/container-worker.ts";
import type { EntryType, ManifestType } from "../tools/testing/container-worker.ts";
import { withReleases } from "./close.ts";

/** Windows host modes/link privileges do not prove the mandatory private Linux guard. */
const POSIX = {
  skip: platform === "win32" ? "Host POSIX modes and link privileges are not portable observations." : false,
};

/** Native observations, rather than requested creation modes, prove borrowed entries stay intact. */
async function inspect(path: string) {
  const info = await lstat(path, { bigint: true });
  return {
    directory: info.isDirectory(),
    alias: info.isSymbolicLink(),
    dev: info.dev,
    ino: info.ino,
    uid: info.uid,
    gid: info.gid,
    mode: info.mode,
    links: info.nlink,
    bytes: info.size,
  };
}

/** Acquires cleanup immediately; owner-writable fixtures never need a chmod traversal. */
async function fixture(action: (root: string) => Promise<void>): Promise<void> {
  await withReleases(async (releases) => {
    const acquired = await own(await mkdtemp(join(tmpdir(), "opfs-input-control-")));
    releases.push(() => acquired.close());
    await action(acquired.directory);
  });
}

describe("container copy admission", () => {
  it("retains an absolute volume-root identity throughout private acquisition and cleanup", async () => {
    await fixture(async (root) => {
      // C: is drive-relative on Windows; it cannot stand in for the observed C:\ root.
      const volume = parse(root).root;
      const canonical = await locate(volume);
      expect(isAbsolute(canonical)).toBe(true);
      expect(dirname(canonical)).toBe(canonical);
      expect(parse(canonical).root).toBe(canonical);
      expect((await lstat(canonical)).isDirectory()).toBe(true);
      const acquired = await own(await mkdtemp(join(root, "volume-control-")));
      await withReleases(async (releases) => {
        releases.push(() => acquired.close());
        expect(acquired.identity.observations.at(-1)?.[0]).toBe(canonical);
        await acquired.verify();
        expect(await locate(volume)).toBe(canonical);
      });
    });
  });
  it("admits a restored fixture only when it matches the source store manifest", async () => {
    await fixture(async (root) => {
      const repository = join(root, "repository");
      await mkdir(join(repository, "node_modules"), { recursive: true });
      await mkdir(join(repository, "tests/fixtures"), { recursive: true });
      await mkdir(join(repository, "tools/testing"), { recursive: true });
      const manifest = "tests/fixtures/store.json";
      const stored = "tests/fixtures/restored.json";
      const unlisted = "tests/fixtures/unlisted.json";
      const bytes = new Uint8Array([0, 255, 128]);
      const tracked = [
        "mod.ts",
        "deno.json",
        "deno.lock",
        "package.json",
        "tools/testing/container-worker.ts",
        "tools/testing/attest.sh",
        "tools/testing/attest.ts",
        manifest,
      ];
      for (const name of tracked) await writeFile(join(repository, name), "");
      await writeFile(
        join(repository, manifest),
        JSON.stringify({
          version: 1,
          files: { [stored]: { size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } },
        }),
      );
      await writeFile(join(repository, stored), bytes);
      await writeFile(join(repository, unlisted), bytes);
      const options = { temporary: root, run: async () => tracked.join("\0") };
      const admitted = await open(repository, options);
      try {
        expect(Object.keys(admitted.manifest.entries)).toContain(`source/${stored}`);
        expect(Object.keys(admitted.manifest.entries)).not.toContain(`source/${unlisted}`);
      } finally {
        await admitted.close();
      }
      await writeFile(join(repository, stored), new Uint8Array([1, 255, 128]));
      await expect(open(repository, options)).rejects.toThrow("Stored container fixture is missing or does not match");
    });
  });
  it("classifies real catalog differences with full digests and finite retained entries", () => {
    const value: EntryType = { kind: "file", mode: 0o600, links: 1, bytes: 1, sha256: "a" };
    const before = {
      paths: ["original"],
      root: { uid: 1000, gid: 1000, mode: 0o755 },
      entries: Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`deno-cache/${index}`, value])),
    };
    const after = {
      paths: ["new"],
      root: { uid: 1000, gid: 1000, mode: 0o700 },
      entries: {
        ...Object.fromEntries(
          Array.from({ length: 40 }, (_, index) => [`deno-cache/${index}`, { ...value, sha256: "b" }]),
        ),
        "source/mod.ts": value,
        "source/node_modules/a": value,
        "source/node_modules-example.ts": value,
      },
    };
    const result = changes(before, after);
    expect(result.scopes).toEqual({ source: 2, dependencies: 1, cache: 40 });
    expect(result.changedEntries).toBe(43);
    expect(result.differences.length).toBe(32);
    expect(result.omittedDifferences).toBe(11);
    expect(result.sourceMembership).toEqual({ addedCount: 1, removedCount: 1, added: ["new"], removed: ["original"] });
    expect(result.beforeSha256).toBe(createHash("sha256").update(JSON.stringify(before)).digest("hex"));
    expect(result.afterSha256).toBe(createHash("sha256").update(JSON.stringify(after)).digest("hex"));
    expect(result.root).toEqual({ before: before.root, after: after.root });
  });
  it("settles one cached private cleanup without restoring descendant permissions", async () => {
    await fixture(async (root) => {
      const acquired = await own(await mkdtemp(join(root, "private-")));
      await mkdir(join(acquired.directory, "child"));
      await writeFile(join(acquired.directory, "child/bytes"), new Uint8Array([0, 255, 128]));
      const closing = acquired.close();
      expect(acquired.close()).toBe(closing);
      await closing;
      expect(acquired.close()).toBe(closing);
      let failure: unknown;
      try {
        await lstat(acquired.directory);
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({ code: "ENOENT" });
    });
  });
  it("retains admission failure and refused substituted-root cleanup independently", POSIX, async () => {
    await fixture(async (root) => {
      const repository = join(root, "repository");
      await mkdir(join(repository, "node_modules"), { recursive: true });
      const primary = new Error("controlled admission failure");
      const bytes = new Uint8Array([0, 255, 128, 13, 10, 42]);
      let replaced = "";
      let owned: Awaited<ReturnType<typeof inspect>> | undefined;
      let replacement: Awaited<ReturnType<typeof inspect>> | undefined;
      let sentinel: Awaited<ReturnType<typeof inspect>> | undefined;
      let failure: unknown;
      try {
        await open(repository, {
          temporary: root,
          run: async () => {
            const name = (await readdir(root)).find((value) => value.startsWith("opfs-container-"));
            if (!name) throw new Error("Actual acquired staging directory was not observed.");
            replaced = join(root, name);
            owned = await inspect(replaced);
            await rename(replaced, join(root, "moved-private"));
            await mkdir(replaced, { mode: 0o755 });
            await writeFile(join(replaced, "sentinel"), bytes);
            // The supervisor's private umask may reduce mkdir's requested mode.
            replacement = await inspect(replaced);
            sentinel = await inspect(join(replaced, "sentinel"));
            throw primary;
          },
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(AggregateError);
      if (!(failure instanceof AggregateError)) throw new Error("Admission and cleanup did not retain both outcomes.");
      if (!owned || !replacement || !sentinel) throw new Error("Replacement fixture was not completely acquired.");
      expect(failure.cause).toBe(primary);
      expect(failure.errors.length).toBe(2);
      expect(failure.errors[0]).toBe(primary);
      const cleanup: unknown = failure.errors[1];
      expect(cleanup).toBeInstanceOf(Error);
      if (!(cleanup instanceof Error)) throw new Error("Refused cleanup did not retain its own failure.");
      expect(cleanup).not.toBe(primary);
      expect(cleanup.cause).toEqual({
        path: replaced,
        expected: {
          directory: true,
          alias: false,
          dev: String(owned.dev),
          ino: String(owned.ino),
          uid: String(owned.uid),
          gid: String(owned.gid),
        },
        actual: {
          directory: true,
          alias: false,
          dev: String(replacement.dev),
          ino: String(replacement.ino),
          uid: String(replacement.uid),
          gid: String(replacement.gid),
        },
      });
      expect(new Uint8Array(await readFile(join(replaced, "sentinel")))).toEqual(bytes);
      expect(await inspect(replaced)).toEqual(replacement);
      expect(await inspect(join(replaced, "sentinel"))).toEqual(sentinel);
    });
  });
  it("refuses a substituted physical root and preserves outside bytes and modes", POSIX, async () => {
    await fixture(async (root) => {
      const directory = await mkdtemp(join(root, "owned-")), moved = join(root, "moved");
      const acquired = await own(directory);
      await rename(directory, moved);
      await mkdir(directory, { mode: 0o755 });
      const bytes = new Uint8Array([0, 255, 128, 13, 10, 42]);
      await writeFile(join(directory, "sentinel"), bytes);
      const before = await inspect(directory), sentinel = await inspect(join(directory, "sentinel"));
      const failure = acquired.close();
      await expect(failure).rejects.toThrow();
      expect(acquired.close()).toBe(failure);
      expect(new Uint8Array(await readFile(join(directory, "sentinel")))).toEqual(bytes);
      expect(await inspect(directory)).toEqual(before);
      expect(await inspect(join(directory, "sentinel"))).toEqual(sentinel);
    });
  });
  it("refuses a replaced parent alias without traversing its outside descendant", POSIX, async () => {
    await fixture(async (root) => {
      const parent = join(root, "parent"), moved = join(root, "old-parent"), outside = join(root, "outside");
      await mkdir(parent);
      const directory = await mkdtemp(join(parent, "owned-"));
      const acquired = await own(directory);
      await mkdir(join(outside, directory.slice(parent.length + 1)), { recursive: true, mode: 0o755 });
      const borrowed = join(outside, directory.slice(parent.length + 1));
      const sentinel = join(borrowed, "sentinel");
      const bytes = new Uint8Array([0, 255, 128, 13, 10, 42]);
      await writeFile(sentinel, bytes);
      const before = await inspect(borrowed), sentinelBefore = await inspect(sentinel);
      await rename(parent, moved);
      await symlink(outside, parent);
      await expect(acquired.close()).rejects.toThrow();
      expect(new Uint8Array(await readFile(sentinel))).toEqual(bytes);
      expect(await inspect(borrowed)).toEqual(before);
      expect(await inspect(sentinel)).toEqual(sentinelBefore);
    });
  });
  it("removes an owned descendant alias without acquiring its outside target", POSIX, async () => {
    await fixture(async (root) => {
      const outside = join(root, "outside");
      await mkdir(outside, { mode: 0o755 });
      const bytes = new Uint8Array([0, 255, 128, 13, 10, 42]);
      await writeFile(join(outside, "sentinel"), bytes);
      const before = await inspect(outside), sentinel = await inspect(join(outside, "sentinel"));
      const acquired = await own(await mkdtemp(join(root, "owned-")));
      await symlink(outside, join(acquired.directory, "borrowed"));
      await acquired.close();
      expect(new Uint8Array(await readFile(join(outside, "sentinel")))).toEqual(bytes);
      expect(await inspect(outside)).toEqual(before);
      expect(await inspect(join(outside, "sentinel"))).toEqual(sentinel);
    });
  });
  it("copies binary files independently without needing host links or POSIX permissions", async () => {
    await fixture(async (root) => {
      const source = join(root, "original"), target = join(root, "source");
      await mkdir(source);
      const bytes = new Uint8Array([0, 255, 128, 13, 10, 42]);
      await writeFile(join(source, "a"), bytes);
      await copy(source, target, [[source, target]]);
      await writeFile(join(source, "a"), new Uint8Array([7]));
      expect(new Uint8Array(await readFile(join(target, "a")))).toEqual(bytes);
    });
  });
  it("emits portable Linux headers and relative aliases without host symlink privileges", async () => {
    await fixture(async (root) => {
      await mkdir(join(root, "source"));
      const bytes = new Uint8Array([0, 255, 128, 13, 10, 42]);
      await writeFile(join(root, "source/a"), bytes);
      const manifest: ManifestType = {
        version: 1,
        roots: ["source"],
        entries: {
          source: { kind: "directory", mode: 0o555 },
          "source/a": {
            kind: "file",
            mode: 0o444,
            links: 1,
            bytes: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          },
          "source/alias": { kind: "link", mode: 0o777, target: "a" },
        },
      };
      await writeFile(join(root, "manifest.json"), JSON.stringify(manifest));
      const archive = join(root, "inputs.tar");
      const authority = await pack(root, manifest, archive);
      expect(authority.name).toBe("archiver");
      // Independently decode these fixed, short POSIX tar headers. No extractor
      // or candidate manifest supplies the expected bytes, kind or alias target.
      const tar = await readFile(archive), decoder = new TextDecoder();
      const fields = new Map<string, { mode: number; kind: string; target: string; bytes: Uint8Array }>();
      for (let offset = 0; offset < tar.length && tar[offset] !== 0;) {
        const text = (start: number, length: number): string =>
          decoder.decode(tar.subarray(offset + start, offset + start + length)).split("\0")[0] ?? "";
        const size = Number.parseInt(text(124, 12), 8);
        fields.set(text(0, 100), {
          mode: Number.parseInt(text(100, 8), 8),
          kind: text(156, 1),
          target: text(157, 100),
          bytes: tar.subarray(offset + 512, offset + 512 + size),
        });
        offset += 512 + Math.ceil(size / 512) * 512;
      }
      expect([...fields.keys()]).toEqual(["manifest.json", "source/", "source/a", "source/alias"]);
      expect(fields.get("source/")?.mode).toBe(0o700);
      expect(manifest.entries.source?.mode).toBe(0o555);
      expect(fields.get("source/a")?.mode).toBe(0o444);
      expect(new Uint8Array(fields.get("source/a")!.bytes)).toEqual(bytes);
      expect(fields.get("source/alias")?.kind).toBe("2");
      expect(fields.get("source/alias")?.target).toBe("a");
    });
  });
  it("separates extraction directory authority from final protection even for noncontiguous roots", async () => {
    await fixture(async (root) => {
      await mkdir(join(root, "first"));
      await mkdir(join(root, "second"));
      const a = new Uint8Array([0, 255, 128]), b = new Uint8Array([19, 37]);
      await writeFile(join(root, "first/a"), a);
      await writeFile(join(root, "second/b"), b);
      // This is an independently authored noncontiguous archive order, not a production catalog snapshot.
      const manifest: ManifestType = {
        version: 1,
        roots: ["first", "second"],
        entries: {
          first: { kind: "directory", mode: 0o555 },
          second: { kind: "directory", mode: 0o555 },
          "second/b": { kind: "file", mode: 0o444 },
          "first/a": { kind: "file", mode: 0o444 },
        },
      };
      const declaration = JSON.stringify(manifest);
      await writeFile(join(root, "manifest.json"), declaration);
      const archive = join(root, "noncontiguous.tar");
      await pack(root, manifest, archive);
      const bytes = await readFile(archive), decoder = new TextDecoder();
      const entries = new Map<string, { mode: number; bytes: Uint8Array }>();
      for (let offset = 0; offset < bytes.length && bytes[offset] !== 0;) {
        const field = (start: number, length: number): string =>
          decoder.decode(bytes.subarray(offset + start, offset + start + length)).split("\0")[0] ?? "";
        const size = Number.parseInt(field(124, 12), 8);
        entries.set(field(0, 100), {
          mode: Number.parseInt(field(100, 8), 8),
          bytes: bytes.subarray(offset + 512, offset + 512 + size),
        });
        offset += 512 + Math.ceil(size / 512) * 512;
      }
      expect(entries.get("first/")?.mode).toBe(0o700);
      expect(entries.get("second/")?.mode).toBe(0o700);
      expect(new Uint8Array(entries.get("first/a")!.bytes)).toEqual(a);
      expect(new Uint8Array(entries.get("second/b")!.bytes)).toEqual(b);
      expect(decoder.decode(entries.get("manifest.json")!.bytes)).toBe(declaration);
      expect(manifest.entries.first?.mode).toBe(0o555);
      expect(manifest.entries.second?.mode).toBe(0o555);
      expect(await readFile(join(root, "manifest.json"), "utf8")).toBe(declaration);
    });
  });

  it("keeps compiled dependency build/dist bytes while omitting repository administration", async () => {
    await fixture(async (root) => {
      const source = join(root, "installed"), target = join(root, "source");
      await mkdir(join(source, "build"), { recursive: true });
      await mkdir(join(source, "dist"));
      await mkdir(join(source, ".git"));
      await writeFile(join(source, "build/index.js"), "export const build = true;");
      await writeFile(join(source, "dist/index.js"), "export const dist = true;");
      await writeFile(join(source, ".git/HEAD"), "not a runtime input");
      await copy(source, target, [[source, target]], undefined, undefined, new Set([".git", ".tmp", ".release"]));
      expect(await readFile(join(target, "build/index.js"), "utf8")).toBe("export const build = true;");
      expect(await readFile(join(target, "dist/index.js"), "utf8")).toBe("export const dist = true;");
      await expect(lstat(join(target, ".git"))).rejects.toThrow();
    });
  });
  it(
    "materializes legitimate input hardlinks independently and rebases an absolute internal alias",
    POSIX,
    async () => {
      await fixture(async (root) => {
        const source = join(root, "original"), target = join(root, "source");
        await mkdir(source);
        await writeFile(join(source, "a"), "independent bytes");
        await link(join(source, "a"), join(source, "b"));
        await symlink(join(source, "a"), join(source, "alias"));
        expect((await lstat(join(source, "a"))).nlink).toBe(2);
        await copy(source, target, [[source, target]]);
        expect((await lstat(join(target, "a"))).nlink).toBe(1);
        expect((await lstat(join(target, "b"))).nlink).toBe(1);
        expect(await realpath(join(target, "alias"))).toBe(join(target, "a"));
        expect(await readFile(join(target, "alias"), "utf8")).toBe("independent bytes");
        await writeFile(join(source, "a"), "changed original");
        expect(await readFile(join(target, "a"), "utf8")).toBe("independent bytes");
        expect(await readFile(join(target, "b"), "utf8")).toBe("independent bytes");
      });
    },
  );

  it("rejects an escaped alias without acquiring its target", POSIX, async () => {
    await fixture(async (root) => {
      const source = join(root, "original"), target = join(root, "source");
      await mkdir(source);
      await writeFile(join(root, "borrowed"), "leave borrowed bytes alone");
      await symlink(join(root, "borrowed"), join(source, "alias"));
      await expect(copy(source, target, [[source, target]])).rejects.toThrow();
      expect(await readFile(join(root, "borrowed"), "utf8")).toBe("leave borrowed bytes alone");
    });
  });

  it("checks an independent manifest against bytes, exact membership and readonly modes", POSIX, async () => {
    await fixture(async (root) => {
      const source = join(root, "source");
      await mkdir(source, { mode: 0o755 });
      await writeFile(join(source, "a"), "oracle");
      await chmod(join(source, "a"), 0o444);
      await chmod(source, 0o700);
      const manifest: ManifestType = {
        version: 1,
        roots: ["source"],
        entries: {
          source: { kind: "directory", mode: 0o700 },
          "source/a": {
            kind: "file",
            mode: 0o444,
            links: 1,
            bytes: 6,
            sha256: createHash("sha256").update("oracle").digest("hex"),
          },
        },
      };
      await verify(root, manifest);
      await chmod(join(source, "a"), 0o644);
      await expect(verify(root, manifest)).rejects.toThrow();
      await writeFile(join(source, "a"), "broken");
      await chmod(join(source, "a"), 0o444);
      await expect(verify(root, manifest)).rejects.toThrow();
      await chmod(source, 0o755);
      await writeFile(join(source, "unexpected"), "extra input");
      await chmod(source, 0o700);
      await expect(verify(root, manifest)).rejects.toThrow();
      await chmod(source, 0o700);
    });
  });

  it("rejects target hardlink substitution even when the byte digest agrees", POSIX, async () => {
    await fixture(async (root) => {
      const source = join(root, "source");
      await mkdir(source);
      await writeFile(join(root, "borrowed"), "oracle");
      await link(join(root, "borrowed"), join(source, "a"));
      await chmod(join(source, "a"), 0o444);
      await chmod(source, 0o700);
      const manifest: ManifestType = {
        version: 1,
        roots: ["source"],
        entries: {
          source: { kind: "directory", mode: 0o700 },
          "source/a": {
            kind: "file",
            mode: 0o444,
            links: 1,
            bytes: 6,
            sha256: createHash("sha256").update("oracle").digest("hex"),
          },
        },
      };
      await expect(verify(root, manifest)).rejects.toThrow();
      expect(await readFile(join(root, "borrowed"), "utf8")).toBe("oracle");
      await unlink(join(root, "borrowed"));
      await chmod(source, 0o700);
    });
  });

  it("preserves cancellation reason before acquiring destination files", async () => {
    await fixture(async (root) => {
      const source = join(root, "original"), target = join(root, "source");
      await mkdir(source);
      await writeFile(join(source, "a"), "kept");
      const controller = new AbortController(), reason = { reason: "owned cancellation" };
      controller.abort(reason);
      let rejected: unknown;
      try {
        await copy(source, target, [[source, target]], undefined, controller.signal);
      } catch (error) {
        rejected = error;
      }
      expect(rejected).toBe(reason);
      await expect(lstat(target)).rejects.toThrow();
      expect(await readFile(join(source, "a"), "utf8")).toBe("kept");
    });
  });
});
