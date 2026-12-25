/**
 * What every SQLite engine gives, whatever form the engine has.
 *
 * An **engine** is SQLite itself: a Wasm module, a script or a native library. It opens **connections**. A connection
 * has the `prepare()` contract of `node:sqlite`, so `createSqliteDriver()` and other libraries that take a connected
 * SQLite database accept it.
 *
 * @module
 */
import type { SqliteDatabase } from "../driver.ts";
import { decodeReply, encodeParameters, type ReplyType } from "./frame.ts";

/** A value that goes into or comes out of a statement. Integers come out as numbers. */
export type SqliteValueType = string | number | bigint | boolean | null | undefined | Uint8Array;

/** A row, with a key for each column. */
export type SqliteRowType = Record<string, SqliteValueType>;

/** One statement. It runs at once and returns copies. */
export interface SqlitePreparedStatement {
  /** Returns every row. */
  all(...values: SqliteValueType[]): SqliteRowType[];
  /** Returns the first row, or `undefined`. */
  get(...values: SqliteValueType[]): SqliteRowType | undefined;
  /** Runs the statement and reports how many rows it changed. */
  run(...values: SqliteValueType[]): { readonly changes: number };
}

/** An open connection. The caller closes it. */
export interface SqliteConnection extends SqliteDatabase, Disposable {
  /** Holds one SQL statement. The engine compiles it each time it runs. */
  prepare(sql: string): SqlitePreparedStatement;
  /** Closes the connection. A second call does nothing. */
  close(): void;
}

/** A connection whose whole database can be copied. It is how a database in memory is kept. */
export interface SqliteEngineConnection extends SqliteConnection {
  /** Returns the database as the bytes of a SQLite file. Save them where you like. */
  save(): Uint8Array<ArrayBuffer>;
  /** Replaces a database in memory with the bytes of a SQLite file. */
  restore(bytes: Uint8Array): void;
}

/** Settings for one connection. */
export interface SqliteOpenOptionsType {
  /** Refuses every change. The file must exist. */
  readonly readOnly?: boolean;
}

/** Where an engine runs. */
export type SqliteBackendType = "host" | "node" | "ffi" | "wasm" | "script";

/** SQLite in one form. */
export interface SqliteEngine {
  /** Where the engine runs. */
  readonly backend: SqliteBackendType;
  /** Whether it can open a file by path. An engine without files opens only `:memory:`. */
  readonly files: boolean;
  /** Opens a connection. */
  open(path: string, options?: SqliteOpenOptionsType): SqliteConnection;
}

/** A failure that SQLite reported. */
export class SqliteError extends Error {
  /** SQLite's extended result code. The low byte is the primary code: 5 is busy, 19 is a broken constraint. */
  readonly errcode: number;
  /** Creates the error. */
  constructor(errcode: number, message: string) {
    super(message);
    this.name = "SqliteError";
    this.errcode = errcode;
  }
}

/** The four calls that a form of the engine supplies. A failed call throws {@link SqliteError}. */
export interface SqliteCallsType {
  /** Runs one statement and passes its encoded reply to `read`. The bytes are borrowed until `read` returns. */
  run(sql: string, parameters: Uint8Array<ArrayBuffer>, read: (reply: Uint8Array) => ReplyType): ReplyType;
  /** Returns the database file as new bytes. */
  save(): Uint8Array<ArrayBuffer>;
  /** Replaces the database. */
  restore(bytes: Uint8Array): void;
  /** Closes the connection. */
  close(): void;
}

/** Builds a connection from the calls of one engine. */
export function createConnection(calls: SqliteCallsType): SqliteEngineConnection {
  let open = true;
  const check = () => {
    if (!open) throw new SqliteError(21, "The database is closed.");
  };
  const run = (sql: string, values: readonly SqliteValueType[]) => {
    check();
    return calls.run(sql, encodeParameters(values), decodeReply);
  };
  const close = () => {
    if (!open) return;
    open = false;
    calls.close();
  };
  return {
    prepare: (sql) => ({
      all: (...values) => run(sql, values).rows,
      get: (...values) => run(sql, values).rows[0],
      run: (...values) => ({ changes: run(sql, values).changes }),
    }),
    save() {
      check();
      return calls.save();
    },
    restore(bytes) {
      check();
      calls.restore(bytes);
    },
    close,
    [Symbol.dispose]: close,
  };
}

/** Refuses a path that an engine without files would keep only in memory. The data would be lost without a sign. */
export function checkMemoryPath(path: string): void {
  if (path !== ":memory:") {
    throw new TypeError(
      `This SQLite engine has no files, so it cannot open ${JSON.stringify(path)}. ` +
        "Open ':memory:', and keep the database with save() and restore().",
    );
  }
}
