import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { after, describe, it } from "node:test";
import { expect } from "@std/expect";
import type { FfiHostType } from "#src/native/ffi.ts";
import { createFfiSqlite } from "#src/backend/sqlite/engine/ffi.ts";
import { loadFfiSqlite, loadNodeSqlite } from "#src/backend/sqlite/engine/load.ts";
import { createNodeSqlite, type SqliteAddon, type SqliteNativeEngine } from "#src/backend/sqlite/engine/node.ts";
import { engineCases, use } from "./sqlite.ts";

/** `mise run build:native` writes both files here; CI sets `OPFS_NATIVE_DIR` to the downloaded build. */
const folder = process.env.OPFS_NATIVE_DIR ?? join(process.cwd(), ".tmp", "native");
const library = join(
  folder,
  process.platform === "win32" ? "opfs_sqlite.dll" : `libopfs_sqlite.${process.platform === "darwin" ? "dylib" : "so"}`,
);
const addon = () => createRequire(import.meta.url)(join(folder, "sqlite.node")) as SqliteAddon;

/** This runtime's FFI. */
async function host(): Promise<FfiHostType> {
  const deno = (globalThis as unknown as { Deno?: { dlopen: never } }).Deno;
  if (deno) return { deno } as FfiHostType;
  if ((globalThis as { Bun?: unknown }).Bun) return { bun: await import("bun:ffi" as string) } as FfiHostType;
  return { node: process.getBuiltinModule("node:ffi") } as unknown as FfiHostType;
}

/** Keeps a file, then opens it again without the right to change it. */
async function fileCase(engine: SqliteNativeEngine): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "opfs-sqlite-"));
  try {
    const path = join(directory, "é.sqlite");
    await use(engine.open(path), (database) => database.prepare("CREATE TABLE t AS SELECT 7 AS a").run());
    await use(engine.open(path, { readOnly: true }), (again) => {
      expect(again.prepare("SELECT a FROM t").get()!.a).toBe(7);
      expect(() => again.prepare("DROP TABLE t").run()).toThrow("readonly");
    });
    expect(() => engine.open(join(directory, "missing", "x.sqlite"))).toThrow("unable to open");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe("SQLite as a Node-API addon", () => {
  engineCases(() => createNodeSqlite(addon()));
  it("keeps a file on disk", () => fileCase(createNodeSqlite(addon())));
  it("loads an addon by its path", () => fileCase(loadNodeSqlite(join(folder, "sqlite.node"))));
  it("refuses an addon with another protocol version", () => {
    expect(() => createNodeSqlite({ ...addon(), ABI_VERSION: 2 })).toThrow("protocol 2");
  });
});

describe("SQLite through this runtime's FFI", () => {
  const opened: Disposable[] = [];
  after(() => opened.forEach((engine) => engine[Symbol.dispose]()));
  engineCases(async () => {
    const engine = createFfiSqlite(library, await host());
    opened.push(engine);
    return engine;
  });
  it("keeps a file on disk", async () => {
    await use(createFfiSqlite(library, await host()), fileCase);
  });
  it("finds the FFI of this runtime", () => use(loadFfiSqlite(library), fileCase));
  it("refuses calls after the library is unloaded", async () => {
    const engine = createFfiSqlite(library, await host());
    const database = engine.open(":memory:");
    engine[Symbol.dispose]();
    engine[Symbol.dispose]();
    expect(() => database.prepare("SELECT 1").all()).toThrow("unloaded");
    database.close();
  });
});
