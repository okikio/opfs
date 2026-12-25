/** One suite for every form of the SQLite engine. A form that passes gives the same answers as the others. @module */
import { it } from "node:test";
import { expect } from "@std/expect";
import { createFileSystem } from "../../mod.ts";
import { createSqliteAdapter } from "#src/backend/sqlite/adapter.ts";
import {
  type SqliteConnection,
  type SqliteEngine,
  type SqliteEngineConnection,
} from "#src/backend/sqlite/engine/mod.ts";

/** Whether the connection can copy its database. The host's engine cannot. */
const copies = (connection: SqliteConnection): connection is SqliteEngineConnection => "save" in connection;

/** Closes `resource` after `body`, also when `body` fails. Node.js 22 cannot parse a `using` declaration. */
export async function use<Resource extends Disposable, Result>(
  resource: Resource,
  body: (resource: Resource) => Result | Promise<Result>,
): Promise<Result> {
  try {
    return await body(resource);
  } finally {
    resource[Symbol.dispose]();
  }
}

/** Registers every case for one engine. */
export function engineCases(start: () => SqliteEngine | Promise<SqliteEngine>): void {
  const test = (name: string, body: (database: SqliteConnection, engine: SqliteEngine) => void | Promise<void>) =>
    it(name, async () => {
      const engine = await start();
      await use(engine.open(":memory:"), (database) => body(database, engine));
    });

  test("returns every kind of value as it was given", (database) => {
    const bytes = new Uint8Array([0, 1, 255]);
    const values = ["é🙂", 0.5, -7, Number.MAX_SAFE_INTEGER, null, bytes, new Uint8Array()];
    const row = database.prepare("SELECT ? a, ? b, ? c, ? d, ? e, ? f, ? g").get(...values)!;
    expect(Object.values(row).map((value) => value instanceof Uint8Array ? [...value] : value)).toEqual([
      ...values.slice(0, 5),
      [0, 1, 255],
      [],
    ]);
    expect(Object.values(database.prepare("SELECT ?, typeof(?)").get(true, undefined)!)).toEqual([1, "null"]);
    expect(database.prepare("SELECT 1 WHERE 0").get()).toBeUndefined();
  });

  test("keeps text after a NUL character", (database, engine) => {
    // Deno's own node:sqlite ends the text there, so only the package's engines promise this.
    if (engine.backend === "host") return;
    expect(database.prepare("SELECT ? AS a").get("a\0b")!.a).toBe("a\0b");
  });

  test("counts changed rows, and gives rows in order", (database) => {
    database.prepare("CREATE TABLE t (a INTEGER PRIMARY KEY, b TEXT UNIQUE) STRICT").run();
    expect(database.prepare("INSERT INTO t VALUES (1, 'x'), (2, 'y')").run().changes).toBe(2);
    expect(database.prepare("UPDATE t SET b = b || '!' WHERE a > ?").run(1).changes).toBe(1);
    expect(database.prepare("SELECT b FROM t ORDER BY a DESC").all().map(({ b }) => b)).toEqual(["y!", "x"]);
    expect(database.prepare("DELETE FROM t RETURNING a").all().length).toBe(2);
  });

  test("keeps SQLite's code and text in an error, and stays usable", (database) => {
    database.prepare("CREATE TABLE t (a INTEGER UNIQUE)").run();
    database.prepare("INSERT INTO t VALUES (1)").run();
    let failure: unknown;
    try {
      database.prepare("INSERT INTO t VALUES (1)").run();
    } catch (error) {
      failure = error;
    }
    expect((failure as { errcode: number }).errcode & 0xff).toBe(19);
    expect((failure as Error).message).toContain("UNIQUE constraint failed");
    expect(() => database.prepare("SELECT missing_name").all()).toThrow("no such column");
    expect(database.prepare("SELECT count(*) AS count FROM t").get()!.count).toBe(1);
  });

  test("refuses an integer that a JavaScript number cannot hold", (database) => {
    expect(() => database.prepare("SELECT 9007199254740993 AS a").get()).toThrow(RangeError);
  });

  test("grows its memory for a large value", (database) => {
    const large = new Uint8Array(20 * 1024 * 1024).fill(7);
    database.prepare("CREATE TABLE t (a BLOB)").run();
    database.prepare("INSERT INTO t VALUES (?)").run(large);
    const back = database.prepare("SELECT a FROM t").get()!.a as Uint8Array;
    expect([back.length, back[0], back.at(-1)]).toEqual([large.length, 7, 7]);
  });

  test("reads the host's clock and random bytes", (database) => {
    const row = database.prepare("SELECT strftime('%s', 'now') * 1 AS now, hex(randomblob(16)) AS a").get()!;
    expect(Math.abs((row.now as number) - Date.now() / 1000)).toBeLessThan(5);
    expect(row.a).toMatch(/^[0-9A-F]{32}$/);
    expect(database.prepare("SELECT hex(randomblob(16)) AS a").get()!.a).not.toBe(row.a);
  });

  test("closes once and refuses later calls", (database) => {
    database.close();
    database.close();
    expect(() => database.prepare("SELECT 1").all()).toThrow();
  });

  test("copies a whole database to a second connection", (database, engine) => {
    if (!copies(database)) return;
    database.prepare("CREATE TABLE t AS SELECT 7 AS a").run();
    const bytes = database.save();
    return use(engine.open(":memory:") as SqliteEngineConnection, (second) => {
      second.restore(bytes);
      database.prepare("DROP TABLE t").run();
      expect(second.prepare("SELECT a FROM t").get()!.a).toBe(7);
      expect(() => second.restore(new Uint8Array(600).fill(1))).toThrow();
    });
  });

  test("holds files for createSqliteAdapter()", async (database) => {
    const files = createFileSystem(await createSqliteAdapter(database));
    await files.mkdir("/notes");
    await files.writeFile("/notes/today.txt", "hello");
    expect(await files.readText("/notes/today.txt")).toBe("hello");
  });
}
