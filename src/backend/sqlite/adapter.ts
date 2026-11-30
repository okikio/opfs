import type { Adapter } from "../../adapter/definition.ts";
import { createRecordAdapter } from "../../adapter/record.ts";
import {
  createSqliteDriver,
  type SqliteDatabase,
  type SqliteDriverOptionsType,
  type SqliteStatement,
} from "./driver.ts";

/**
 * Options for the SQLite adapter. They are the SQLite driver's options: see {@link SqliteDriverOptionsType}.
 */
export type SqliteAdapterOptionsType = SqliteDriverOptionsType;

/** Minimal connected SQLite database and statement contracts consumed by the driver. */
export type { SqliteDatabase, SqliteStatement };

/**
 * Creates the OPFS primitive translation over a connected SQLite record driver.
 *
 * This stores logical filesystem records in SQL rows. It does not make SQLite
 * use `FileSystem` as its database-file VFS. See the database architecture
 * guide for that opposite direction.
 */
export async function createSqliteAdapter(
  database: SqliteDatabase,
  options: SqliteAdapterOptionsType = {},
): Promise<Adapter> {
  return createRecordAdapter(await createSqliteDriver(database, options), {
    name: "sqlite",
    disposeDriver: true,
  });
}
