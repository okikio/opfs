/**
 * SQLite as plain JavaScript, for a host that has no WebAssembly and no native code.
 *
 * It is `sqlite.wasm`, converted to JavaScript. It gives the same answers and is slower. It adds 1.8 MB to a bundle, or
 * about 600 KB with gzip. Use it as the last choice.
 *
 * @module
 */
// @deno-types="./module.d.ts"
import { instantiate } from "./module.js";
import { createMemoryEngine, type SqliteMemoryEngine } from "./memory.ts";

/** Starts SQLite without WebAssembly. */
export function createScriptSqlite(): SqliteMemoryEngine {
  return createMemoryEngine("script", instantiate());
}
