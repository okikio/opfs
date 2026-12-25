import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { createBrotliSqlite } from "#src/backend/sqlite/engine/brotli.ts";
import { createD1Database, createObjectDatabase } from "#src/backend/sqlite/engine/cloudflare.ts";
import { createEmbeddedSqlite } from "#src/backend/sqlite/engine/embedded.ts";
import { loadFfiSqlite, loadNodeSqlite } from "#src/backend/sqlite/engine/load.ts";
import { getHostSqlite, openSqlite, type SqliteEngine } from "#src/backend/sqlite/engine/mod.ts";
import { createScriptSqlite } from "#src/backend/sqlite/engine/script.ts";
import { createWasmSqlite } from "#src/backend/sqlite/engine/wasm.ts";
import { engineCases, use } from "./sqlite.ts";

const module = () => readFile(new URL(import.meta.resolve("#src/backend/sqlite/engine/sqlite.wasm")));
const simd = () => readFile(new URL(import.meta.resolve("#src/backend/sqlite/engine/sqlite-simd.wasm")));

/** Replaces a property of `target` while `body` runs. */
async function replace<Value>(target: object, name: string, value: unknown, body: () => Value | Promise<Value>) {
  const before = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, writable: true, value });
  try {
    return await body();
  } finally {
    if (before) Object.defineProperty(target, name, before);
    else Reflect.deleteProperty(target, name);
  }
}

describe("SQLite built into the host", () => {
  engineCases(() => getHostSqlite()!);

  it("is undefined when process is missing, has no lookup, or gives an engine that never starts", async () => {
    const stub = {
      DatabaseSync: function () {
        throw new TypeError("Illegal constructor");
      },
    };
    expect(await replace(globalThis, "process", undefined, getHostSqlite)).toBeUndefined();
    expect(await replace(process, "getBuiltinModule", undefined, getHostSqlite)).toBeUndefined();
    expect(await replace(process, "getBuiltinModule", () => stub, getHostSqlite)).toBeUndefined();
  });
});

describe("SQLite as a Wasm module", () => {
  engineCases(async () => await createWasmSqlite(await module()));

  it("accepts bytes, a Response and a compiled module", async () => {
    const bytes = await module();
    for (const source of [bytes, new Response(bytes), await WebAssembly.compile(bytes)]) {
      await use((await createWasmSqlite(source)).open(), (database) => {
        expect(database.prepare("SELECT 1 AS a").get()!.a).toBe(1);
      });
    }
    await expect(createWasmSqlite(new Response("missing", { status: 404 }))).rejects.toThrow("HTTP 404");
  });

  it("refuses a file path, because the data would be only in memory", async () => {
    const engine = await createWasmSqlite(await module());
    expect(() => engine.open("jobs.sqlite")).toThrow("save()");
  });
});

describe("SQLite as a Wasm module with SIMD", () => {
  engineCases(async () => await createWasmSqlite(await simd()));
});

describe("SQLite embedded as text", () => {
  engineCases(createEmbeddedSqlite);
});

describe("SQLite embedded as Brotli text", () => {
  engineCases(createBrotliSqlite);

  it("moves on when the host cannot read Brotli", async () => {
    const native = DecompressionStream;
    const old = function (format: CompressionFormat) {
      if (format !== "gzip") throw new TypeError(`Unsupported format: ${format}`);
      return new native(format);
    };
    await replace(globalThis, "DecompressionStream", old, async () => {
      await expect(createBrotliSqlite()).rejects.toThrow("Unsupported format");
      const database = await openSqlite(":memory:", [createBrotliSqlite, createEmbeddedSqlite]);
      await use(database, () => expect(database.prepare("SELECT 1 AS a").get()!.a).toBe(1));
    });
  });
});

describe("SQLite from @okikio/opfs-native", () => {
  it("throws when the package or the host's modules are missing, so openSqlite() moves on", async () => {
    // This repository does not install the package.
    expect(() => loadNodeSqlite()).toThrow("@okikio/opfs-native");
    const engines = [loadNodeSqlite, loadFfiSqlite, createScriptSqlite].map((load) => () => load());
    await use(await openSqlite(":memory:", engines), (database) => {
      expect(database.prepare("SELECT 1 AS a").get()!.a).toBe(1);
    });
    await replace(globalThis, "process", undefined, () => {
      expect(() => loadNodeSqlite()).toThrow("no require()");
    });
  });
});

describe("SQLite as plain JavaScript", () => {
  engineCases(createScriptSqlite);

  it("starts on a host without WebAssembly", async () => {
    await replace(globalThis, "WebAssembly", undefined, () =>
      use(createScriptSqlite().open(), (database) => {
        expect(database.prepare("SELECT 40 + 2 AS a").get()!.a).toBe(42);
      }));
  });
});

describe("openSqlite()", () => {
  it("uses the first engine that starts, and moves on from one that does not", async () => {
    const tried: string[] = [];
    const engine = (name: string, value: SqliteEngine | undefined | Error) => () => {
      tried.push(name);
      if (value instanceof Error) throw value;
      return value;
    };
    const database = await openSqlite(":memory:", [
      engine("missing", undefined),
      engine("broken", new Error("no")),
      engine("script", createScriptSqlite()),
      engine("never", undefined),
    ]);
    await use(database, () => expect(database.prepare("SELECT 1 AS a").get()!.a).toBe(1));
    expect(tried).toEqual(["missing", "broken", "script"]);
  });

  it("keeps a file on disk, and does not hide a wrong path behind another engine", async () => {
    const folder = await mkdtemp(join(tmpdir(), "opfs-sqlite-"));
    try {
      const path = join(folder, "data.sqlite");
      const engines = [getHostSqlite, createScriptSqlite];
      await use(
        await openSqlite(path, engines),
        (database) => database.prepare("CREATE TABLE t AS SELECT 7 AS a").run(),
      );
      await use(await openSqlite(path, engines, { readOnly: true }), (again) => {
        expect(again.prepare("SELECT a FROM t").get()!.a).toBe(7);
        expect(() => again.prepare("DROP TABLE t").run()).toThrow("readonly");
      });
      await expect(openSqlite(join(folder, "missing", "data.sqlite"), engines)).rejects.toThrow(
        "unable to open",
      );
      const failure = await openSqlite(path, [() => undefined, createScriptSqlite]).catch((error) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(failure.errors.length).toBe(2);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

describe("Cloudflare databases", () => {
  it("adapts D1 and the storage of a Durable Object", () =>
    use(createScriptSqlite().open(), async (database) => {
      const accept = (values: unknown[]) => {
        if (values.some((value) => value === undefined || typeof value === "boolean" || value instanceof Uint8Array)) {
          throw new TypeError("Cloudflare refuses this value.");
        }
        return values.map((value) => value instanceof ArrayBuffer ? new Uint8Array(value) : value) as never[];
      };
      const d1 = createD1Database({
        prepare(sql) {
          const statement = (values: never[]) => ({
            bind: (...next: unknown[]) => statement(accept(next)),
            all: () => {
              const { changes } = /^(CREATE|INSERT)/.test(sql) ? database.prepare(sql).run(...values) : { changes: 0 };
              return Promise.resolve({
                results: changes ? [] : database.prepare(sql).all(...values),
                meta: { changes },
              });
            },
          });
          return statement([]);
        },
      });
      const object = createObjectDatabase({
        exec: (sql, ...values) => {
          const rows = database.prepare(sql).all(...accept(values));
          return { toArray: () => rows };
        },
      });
      database.prepare("CREATE TABLE t (a, b)").run();
      expect(await d1.prepare("INSERT INTO t VALUES (?, ?), (3, 4)").run(true, undefined)).toEqual({ changes: 2 });
      expect(await d1.prepare("SELECT a, b FROM t").get()).toEqual({ a: 1, b: null });
      expect(object.prepare("INSERT INTO t VALUES (?, ?)").run(new Uint8Array([1]), 2n)).toEqual({ changes: 1 });
      expect(object.prepare("SELECT count(*) AS count FROM t").all()).toEqual([{ count: 3 }]);
      expect(object.prepare("SELECT a FROM t WHERE a = 99").get()).toBeUndefined();
    }));
});
