/**
 * SQLite as a Wasm module, for every host that runs WebAssembly.
 *
 * The package has the module as a file, `@okikio/opfs/sqlite/sqlite.wasm`. Nothing is fetched or compiled at import: the
 * caller passes the module in the form that its host has.
 *
 * ```ts ignore
 * import { createWasmSqlite } from "@okikio/opfs/sqlite/wasm";
 *
 * // A browser or a bundler: a separate file.
 * const engine = await createWasmSqlite(await fetch(new URL("./sqlite.wasm", import.meta.url)));
 *
 * // Cloudflare Workers: a compiled module, because a Worker may not compile bytes.
 * import module from "@okikio/opfs/sqlite/sqlite.wasm";
 * const engine = await createWasmSqlite(module);
 * ```
 *
 * `@okikio/opfs/sqlite/sqlite-simd.wasm` is the same engine with SIMD instructions. A host without SIMD refuses it, so
 * name the plain module after it in `openSqlite()`. SQLite was not faster with SIMD in our tests: measure your own work.
 *
 * When a separate file is not possible, use `@okikio/opfs/sqlite/embedded`.
 *
 * Each engine has its own memory, and its databases live there. Use `save()` and `restore()` to keep one. The module
 * imports nothing. `localtime` in SQL is UTC.
 *
 * @module
 */
import { createMemoryEngine, type ExportsType, type SqliteMemoryEngine } from "./memory.ts";

export { SQLITE_ABI_VERSION, type SqliteMemoryEngine } from "./memory.ts";

/** What {@link createWasmSqlite} accepts: a compiled module, module bytes, or a response that holds them. */
export type SqliteWasmSourceType = WebAssembly.Module | BufferSource | Response;

/** Starts SQLite from a Wasm module. Your own build works too. */
export async function createWasmSqlite(source: SqliteWasmSourceType): Promise<SqliteMemoryEngine> {
  if (source instanceof Response && !source.ok) {
    throw new TypeError(`The SQLite module did not load: HTTP ${source.status}.`);
  }
  const module = source instanceof WebAssembly.Module
    ? source
    : await WebAssembly.compile(source instanceof Response ? await source.arrayBuffer() : source);
  const instance = await WebAssembly.instantiate(module, {});
  return createMemoryEngine("wasm", instance.exports as unknown as ExportsType);
}
