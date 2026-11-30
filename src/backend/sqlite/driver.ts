import { createDb0Driver, type Db0PrimitiveType, type Db0Statement } from "../db0/driver.ts";
import type { RecordDriver } from "../../driver/record.ts";

/** Statement shape shared by Node, Bun, Deno, and other SQLite wrappers. */
export interface SqliteStatement {
  /** Returns all matching rows. */
  all(...params: Db0PrimitiveType[]): unknown[] | Promise<unknown[]>;
  /** Returns the first matching row. */
  get(...params: Db0PrimitiveType[]): unknown | Promise<unknown>;
  /** Executes a mutation. */
  run(...params: Db0PrimitiveType[]): unknown | Promise<unknown>;
}

/** Minimal connected SQLite database contract used by the record driver. */
export interface SqliteDatabase {
  /** Compiles one SQL statement. */
  prepare(sql: string): SqliteStatement;
  /** Closes the database when ownership is transferred. */
  close?(): void | Promise<void>;
}

/**
 * Options for the SQLite record driver. The driver stores entries in `table` (default `opfs_entries`) and creates
 * it unless `initialize` is false. With `disposeDatabase`, closing the driver also closes the database.
 */
export interface SqliteDriverOptionsType {
  /** Driver-owned table. Defaults to `opfs_entries`. */
  readonly table?: string;
  /** Creates the table before returning. Defaults to true. */
  readonly initialize?: boolean;
  /** Closes the injected database with the driver. */
  readonly disposeDatabase?: boolean;
}

/** Converts one SQLite statement to db0's asynchronous statement contract. */
class Statement implements Db0Statement {
  /** Runtime-specific SQLite statement borrowed from the connected database. */
  readonly #statement: SqliteStatement;

  /** Binds one prepared statement without executing it. */
  constructor(statement: SqliteStatement) {
    this.#statement = statement;
  }

  /** Returns all rows and normalizes synchronous wrappers to a Promise. */
  async all(...params: Db0PrimitiveType[]): Promise<unknown[]> {
    return await this.#statement.all(...params);
  }

  /** Returns the first row and normalizes synchronous wrappers to a Promise. */
  async get(...params: Db0PrimitiveType[]): Promise<unknown> {
    return await this.#statement.get(...params);
  }

  /** Executes a mutation and reports success after the wrapper returns normally. */
  async run(...params: Db0PrimitiveType[]): Promise<{ readonly success: boolean }> {
    await this.#statement.run(...params);
    return { success: true };
  }
}

/** db0-compatible SQLite database projection used only by the shared SQL record layer. */
class Database {
  /** db0 dialect identity consumed by the shared SQL record driver. */
  readonly dialect = "sqlite" as const;
  /** Caller-owned SQLite database. */
  readonly #database: SqliteDatabase;
  /** Whether the db0 disposal path also closes the SQLite database. */
  readonly #disposeDatabase: boolean;

  /** Retains the connected database and explicit ownership policy. */
  constructor(database: SqliteDatabase, disposeDatabase: boolean) {
    this.#database = database;
    this.#disposeDatabase = disposeDatabase;
  }

  /** Prepares one statement and adapts sync/async result methods. */
  prepare(sql: string): Db0Statement {
    return new Statement(this.#database.prepare(sql));
  }

  /** Closes the connected SQLite database only when ownership was transferred. */
  async dispose(): Promise<void> {
    if (this.#disposeDatabase) await this.#database.close?.();
  }
}

/** Creates a record driver from a connected SQLite database. */
export async function createSqliteDriver(
  database: SqliteDatabase,
  options: SqliteDriverOptionsType = {},
): Promise<RecordDriver> {
  return await createDb0Driver(new Database(database, options.disposeDatabase ?? false), {
    ...(options.table === undefined ? {} : { table: options.table }),
    ...(options.initialize === undefined ? {} : { initialize: options.initialize }),
    disposeDatabase: options.disposeDatabase ?? false,
  });
}
