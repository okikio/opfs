/**
 * The two SQLite databases of Cloudflare Workers, with the same `prepare()` contract as the other connections.
 *
 * - **D1** is a database service. A Worker reaches it through a binding, and every answer comes later.
 * - A **Durable Object** is one small server with a name, which Cloudflare starts when a request needs it. Each object
 *   has its own private SQLite database, and its answers come at once.
 *
 * ```ts ignore
 * import { createD1Database, createObjectDatabase } from "@okikio/opfs/sqlite/cloudflare";
 *
 * const shared = createD1Database(env.DB); // in a Worker
 * const own = createObjectDatabase(this.ctx.storage.sql); // in a Durable Object
 * ```
 *
 * Cloudflare opens and closes both. Neither lets SQL start a transaction.
 *
 * @module
 */
import type { SqlitePreparedStatement, SqliteRowType, SqliteValueType } from "./database.ts";

/** One D1 statement. */
export interface SqliteD1Statement {
  /** Binds positional values and returns a new statement. */
  bind(...values: unknown[]): SqliteD1Statement;
  /** Runs the statement. */
  all(): Promise<{ readonly results?: readonly unknown[] | null; readonly meta?: { readonly changes?: number } }>;
}

/** The part of a D1 binding, or of a D1 session, that the adapter uses. */
export interface SqliteD1Binding {
  /** Prepares one statement. */
  prepare(sql: string): SqliteD1Statement;
}

/** A statement whose answers come later. */
export interface SqliteRemoteStatement {
  /** Returns every row. */
  all(...values: SqliteValueType[]): Promise<SqliteRowType[]>;
  /** Returns the first row, or `undefined`. */
  get(...values: SqliteValueType[]): Promise<SqliteRowType | undefined>;
  /** Runs the statement and reports how many rows it changed. */
  run(...values: SqliteValueType[]): Promise<{ readonly changes: number }>;
}

/** The `sql` part of a Durable Object's storage. */
export interface SqliteObjectStorage {
  /** Runs one statement with positional values. */
  exec(sql: string, ...values: unknown[]): { toArray(): unknown[] };
}

/** Cloudflare takes bytes as an `ArrayBuffer`. It has no booleans in SQL and refuses `undefined`. */
function toCloudflareValue(value: SqliteValueType): unknown {
  if (value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "bigint") {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) throw new RangeError("Cloudflare takes integers up to 2^53 - 1.");
    return number;
  }
  return value instanceof Uint8Array ? value.slice().buffer : value;
}

/** Adapts a D1 binding. */
export function createD1Database(binding: SqliteD1Binding): { prepare(sql: string): SqliteRemoteStatement } {
  return {
    prepare(sql) {
      const statement = binding.prepare(sql);
      const send = async (values: readonly SqliteValueType[]) => {
        const { results, meta } = await statement.bind(...values.map(toCloudflareValue)).all();
        return { rows: (results ?? []) as SqliteRowType[], changes: meta?.changes ?? 0 };
      };
      return {
        all: async (...values) => (await send(values)).rows,
        get: async (...values) => (await send(values)).rows[0],
        run: async (...values) => ({ changes: (await send(values)).changes }),
      };
    },
  };
}

/** Adapts the private database of a Durable Object. Pass `this.ctx.storage.sql`. */
export function createObjectDatabase(sql: SqliteObjectStorage): { prepare(sql: string): SqlitePreparedStatement } {
  const send = (text: string, values: readonly SqliteValueType[]) =>
    sql.exec(text, ...values.map(toCloudflareValue)).toArray() as SqliteRowType[];
  return {
    prepare: (text) => ({
      all: (...values) => send(text, values),
      get: (...values) => send(text, values)[0],
      run(...values) {
        send(text, values);
        // The cursor's own count includes index rows, so ask SQLite how many table rows changed.
        return {
          changes: Number(
            sql.exec("SELECT changes() AS changes").toArray().map((row) => (row as SqliteRowType).changes)[0],
          ),
        };
      },
    }),
  };
}
