/**
 * The SQLite that is built into the runtime: `node:sqlite` in Node.js, Deno and Bun.
 *
 * This module has no `node:` import, so a browser bundle can hold it. It looks for the engine only when you call
 * {@link getHostSqlite}. A host without one gives `undefined`, so you can try the next engine.
 *
 * The engine is the host's, and so are its faults. Deno 2.9 ends a text value at its first NUL character. Store such
 * text as bytes, or use one of the package's own engines.
 *
 * @module
 */
import type {
  SqliteConnection,
  SqliteEngine,
  SqliteOpenOptionsType,
  SqlitePreparedStatement,
  SqliteValueType,
} from "./database.ts";

/** The part of `node:sqlite` that this module uses. */
interface ModuleType {
  readonly DatabaseSync: new (path: string, options?: { readonly readOnly?: boolean }) => {
    prepare(sql: string): {
      all(...values: unknown[]): unknown[];
      get(...values: unknown[]): unknown;
      run(...values: unknown[]): { readonly changes: number | bigint };
    };
    close(): void;
  };
}

/** The part of `process` that this module reads. It is not on every host, so read it only through `globalThis`. */
interface HostType {
  readonly process?: { getBuiltinModule?(name: string): unknown };
}

/** The built-in engine. */
export interface SqliteHostEngine extends SqliteEngine {
  /** Where the engine runs. */
  readonly backend: "host";
}

/** The driver takes text, numbers, `null` and bytes. */
function toHostValue(value: SqliteValueType): unknown {
  return value === undefined ? null : typeof value === "boolean" ? Number(value) : value;
}

/** Returns the runtime's own SQLite, or `undefined` when it has none that works. */
export function getHostSqlite(): SqliteHostEngine | undefined {
  let module: ModuleType | undefined;
  try {
    module = (globalThis as HostType).process?.getBuiltinModule?.("node:sqlite") as ModuleType | undefined;
    // Cloudflare Workers has this module, but its constructor always throws. Only a real open shows that.
    if (module) new module.DatabaseSync(":memory:").close();
  } catch {
    return undefined;
  }
  if (!module) return undefined;
  const { DatabaseSync } = module;
  return {
    backend: "host",
    files: true,
    open(path: string, options: SqliteOpenOptionsType = {}): SqliteConnection {
      const database = new DatabaseSync(path, { readOnly: options.readOnly ?? false });
      let open = true;
      const close = () => {
        if (!open) return;
        open = false;
        database.close();
      };
      return {
        prepare(sql): SqlitePreparedStatement {
          const statement = database.prepare(sql);
          type Row = Record<string, SqliteValueType>;
          return {
            all: (...values) => statement.all(...values.map(toHostValue)) as Row[],
            get: (...values) => (statement.get(...values.map(toHostValue)) ?? undefined) as Row | undefined,
            run: (...values) => ({ changes: Number(statement.run(...values.map(toHostValue)).changes) }),
          };
        },
        close,
        [Symbol.dispose]: close,
      };
    },
  };
}
