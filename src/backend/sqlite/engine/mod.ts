/**
 * Open SQLite on any host: use an engine when the host has it, and move on to the next one when it does not.
 *
 * You name the engines, in your order. A bundler then includes only those:
 *
 * ```ts ignore
 * import { getHostSqlite, openSqlite } from "@okikio/opfs/sqlite";
 * import { createWasmSqlite } from "@okikio/opfs/sqlite/wasm";
 *
 * using database = await openSqlite(":memory:", [
 *   getHostSqlite, // Node.js, Deno, Bun
 *   async () => await createWasmSqlite(await fetch("/sqlite.wasm")), // a browser
 *   async () => (await import("@okikio/opfs/sqlite/script")).createScriptSqlite(), // no WebAssembly
 * ]);
 * database.prepare("CREATE TABLE notes (title TEXT)").run();
 * ```
 *
 * The connection has the `prepare()` contract of `node:sqlite`. Give it to `createSqliteDriver()` to keep files in it,
 * or to another library that takes a connected SQLite database.
 *
 * | Host                                     | Engine                                          |
 * | ---------------------------------------- | ----------------------------------------------- |
 * | Node.js, Deno, Bun                       | `getHostSqlite` from this entry                 |
 * | Browser, or any host with WebAssembly    | `@okikio/opfs/sqlite/wasm`, a separate file     |
 * | The same, when files cannot be separate  | `@okikio/opfs/sqlite/embedded`                  |
 * | The same, smaller, on a newer host       | `@okikio/opfs/sqlite/brotli`                    |
 * | No WebAssembly and no native code        | `@okikio/opfs/sqlite/script`, plain JavaScript  |
 * | Only Node-API, or only FFI               | `@okikio/opfs/sqlite/load`, prebuilt files      |
 * | The same, with your own files            | `@okikio/opfs/sqlite/node` and `sqlite/ffi`     |
 * | Cloudflare Workers                       | `@okikio/opfs/sqlite/cloudflare`                 |
 *
 * @module
 */
import { checkMemoryPath, type SqliteConnection, type SqliteEngine, type SqliteOpenOptionsType } from "./database.ts";

export {
  type SqliteBackendType,
  type SqliteConnection,
  type SqliteEngine,
  type SqliteEngineConnection,
  SqliteError,
  type SqliteOpenOptionsType,
  type SqlitePreparedStatement,
  type SqliteRowType,
  type SqliteValueType,
} from "./database.ts";
export { getHostSqlite, type SqliteHostEngine } from "./host.ts";
export type { SqliteDatabase, SqliteStatement } from "../driver.ts";

/** Starts an engine, or returns `undefined` when this host does not have it. */
export type SqliteEngineSourceType = () => SqliteEngine | undefined | Promise<SqliteEngine | undefined>;

/**
 * Opens `path` with the first engine that this host can start.
 *
 * It moves on when an engine is not there, does not start, or has no files and `path` names one. It does **not** move on
 * when an engine starts and cannot open the path: another engine would hide a wrong path or a missing permission. When
 * no engine is left, it throws an `AggregateError` with the reason for each one.
 */
export async function openSqlite(
  path: string,
  engines: readonly SqliteEngineSourceType[],
  options: SqliteOpenOptionsType = {},
): Promise<SqliteConnection> {
  const reasons: unknown[] = [];
  for (const source of engines) {
    let engine: SqliteEngine | undefined;
    try {
      engine = await source();
      if (!engine) throw new TypeError(`${source.name || "An engine"} is not available on this host.`);
      if (!engine.files) checkMemoryPath(path);
    } catch (error) {
      reasons.push(error);
      continue;
    }
    return engine.open(path, options);
  }
  throw new AggregateError(reasons, `No SQLite engine on this host can open ${JSON.stringify(path)}.`);
}
