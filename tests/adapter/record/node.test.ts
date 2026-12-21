import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import type { Db0PrimitiveType } from "../../../src/backend/db0/driver.ts";
import { createSqliteDriver } from "../../../src/backend/sqlite/driver.ts";
import { createRecordAdapter } from "../../../src/adapter/record.ts";
import { createFileSystem } from "../../../mod.ts";
import { withReleases } from "../../harness/close.ts";

/**
 * Real SQLite deliberately retains connector integer text in caller-owned columns.
 * SQLite INTEGER affinity would normalize some malformed text before the library
 * could observe it; TEXT models the string BIGINT contract at the actual boundary.
 */
function table(db: DatabaseSync): void {
  db.exec(
    "CREATE TABLE entries (id TEXT PRIMARY KEY, path TEXT NOT NULL, parent_path TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, data TEXT, size TEXT NOT NULL, last_modified TEXT NOT NULL, media_type TEXT)",
  );
}

/** Narrows the admitted SQLite wrapper parameters at its genuine native boundary. */
function parameters(values: readonly Db0PrimitiveType[]): SQLInputValue[] {
  return values.map((value) => value === undefined ? null : typeof value === "boolean" ? Number(value) : value);
}

describe("SQLite persisted integer metadata", () => {
  for (const field of ["size", "last_modified"] as const) {
    for (const invalid of ["3junk", "3.5", "3e0", "+3", "-0", " 3", "3 ", "", "0x3", "9007199254740992"]) {
      it(`refuses persisted ${field} ${JSON.stringify(invalid)} through get/list/facade`, async () =>
        await withReleases(async (releases) => {
          const db = new DatabaseSync(":memory:");
          releases.push(() => db.close());
          table(db);
          const driver = await createSqliteDriver({
            prepare(sql) {
              const statement = db.prepare(sql);
              return {
                all: (...values) => statement.all(...parameters(values)),
                get: (...values) => statement.get(...parameters(values)),
                run: (...values) => statement.run(...parameters(values)),
              };
            },
          }, { table: "entries", initialize: false });
          const fs = createFileSystem(createRecordAdapter(driver));
          releases.push(() => fs.close());
          await fs.writeFile("/value", "abc");
          expect([...await fs.readFile("/value")]).toEqual([97, 98, 99]);
          const before = db.prepare("SELECT path, data FROM entries").get();
          // The identifier is one of the two authored literals, never external input.
          db.prepare(`UPDATE entries SET ${field} = ? WHERE path = ?`).run(invalid, "/value");
          await expect(driver.get("/value")).rejects.toBeInstanceOf(TypeError);
          await expect(Array.fromAsync(driver.list("/"))).rejects.toBeInstanceOf(TypeError);
          await expect(fs.readFile("/value")).rejects.toMatchObject({ cause: expect.any(TypeError) });
          expect(db.prepare("SELECT path, data FROM entries").get()).toEqual(before);
          db.prepare(`UPDATE entries SET ${field} = ? WHERE path = ?`).run(
            field === "size" ? "003" : "9007199254740991",
            "/value",
          );
          expect([...await fs.readFile("/value")]).toEqual([97, 98, 99]);
          expect((await Array.fromAsync(driver.list("/"))).map((entry) => entry.path)).toEqual(["/value"]);
        }));
    }
  }
});

describe("SQLite persisted record kinds and file fields", () => {
  for (
    const [field, invalid] of [["kind", "unknown"], ["kind", "File"], ["kind", "directory "], ["data", null], [
      "media_type",
      null,
    ]] as const
  ) {
    it(`SQLite refuses stored ${field} ${JSON.stringify(invalid)} without inventing an empty file`, async () =>
      await withReleases(async (releases) => {
        const db = new DatabaseSync(":memory:");
        releases.push(() => db.close());
        table(db);
        const name = "entries";
        const driver = await createSqliteDriver({
          prepare(sql) {
            const statement = db.prepare(sql);
            return {
              all: (...values) => statement.all(...parameters(values)),
              get: (...values) => statement.get(...parameters(values)),
              run: (...values) => statement.run(...parameters(values)),
            };
          },
        }, { table: name, initialize: false });
        const fs = createFileSystem(createRecordAdapter(driver));
        releases.push(() => fs.close());
        await fs.writeFile("/value", new Uint8Array());
        expect([...await fs.readFile("/value")]).toEqual([]);
        db.prepare(`UPDATE ${name} SET ${field} = ? WHERE path = ?`).run(invalid, "/value");
        const saved = db.prepare(`SELECT * FROM ${name} WHERE path = ?`).get("/value");
        await expect(driver.get("/value")).rejects.toThrow();
        await expect(Array.fromAsync(driver.list("/"))).rejects.toThrow();
        await expect(fs.stat("/value")).rejects.toMatchObject({ cause: expect.any(Error) });
        expect(db.prepare(`SELECT * FROM ${name} WHERE path = ?`).get("/value")).toEqual(saved);
        db.prepare(`UPDATE ${name} SET ${field} = ? WHERE path = ?`).run(field === "kind" ? "file" : "", "/value");
        expect([...await fs.readFile("/value")]).toEqual([]);
        expect((await Array.fromAsync(driver.list("/"))).map((entry) => entry.path)).toEqual(["/value"]);
      }));
  }
});
