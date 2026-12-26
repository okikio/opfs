/**
 * SQLite as a Node-API addon, for Node.js, Bun, Deno and Electron.
 *
 * This module never imports the addon. The caller loads it and passes it in:
 *
 * ```ts ignore
 * import { createRequire } from "node:module";
 * import { createNodeSqlite } from "@okikio/opfs/sqlite/node";
 *
 * const engine = createNodeSqlite(createRequire(import.meta.url)("./sqlite.node"));
 * ```
 *
 * `loadNodeSqlite()` in `@okikio/opfs/sqlite/load` finds the prebuilt addon in `@okikio/opfs-native`.
 *
 * @module
 */
import {
  createConnection,
  type SqliteEngine,
  type SqliteEngineConnection,
  SqliteError,
  type SqliteOpenOptionsType,
} from "./database.ts";
import { SQLITE_ABI_VERSION } from "./memory.ts";

/** The exports of the addon, protocol version 1. A failed call throws an error with the message `<code>:<text>`. */
export interface SqliteAddon {
  /** The protocol version of the addon. */
  readonly ABI_VERSION: number;
  /** One connection. */
  readonly Database: new (path: string, readOnly: boolean) => {
    run(sql: string, parameters: Uint8Array): Uint8Array;
    save(): Uint8Array;
    restore(bytes: Uint8Array): void;
    close(): void;
  };
}

/** An engine that opens files and can copy a database. */
export interface SqliteNativeEngine extends SqliteEngine {
  /** Where the engine runs. */
  readonly backend: "node" | "ffi";
  /** Opens a file, or `:memory:`. */
  open(path: string, options?: SqliteOpenOptionsType): SqliteEngineConnection;
}

/** Runs one call of the addon and gives its error the SQLite code. */
function attempt<Value>(call: () => Value): Value {
  try {
    return call();
  } catch (error) {
    const parts = /^(\d+):(.*)$/s.exec(error instanceof Error ? error.message : "");
    throw parts ? new SqliteError(Number(parts[1]), parts[2]!) : error;
  }
}

/** Wraps a loaded addon. Throws when its protocol version differs. */
export function createNodeSqlite(addon: SqliteAddon): SqliteNativeEngine {
  if (addon.ABI_VERSION !== SQLITE_ABI_VERSION) {
    throw new TypeError(`The addon speaks protocol ${addon.ABI_VERSION}; this adapter needs ${SQLITE_ABI_VERSION}.`);
  }
  return {
    backend: "node",
    files: true,
    open(path, options = {}) {
      const database = attempt(() => new addon.Database(path, options.readOnly ?? false));
      return createConnection({
        run: (sql, parameters, read) => read(attempt(() => database.run(sql, parameters))),
        save: () => new Uint8Array(attempt(() => database.save())),
        restore: (bytes) => attempt(() => database.restore(bytes)),
        close: () => database.close(),
      });
    },
  };
}
