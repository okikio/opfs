/**
 * SQLite as text inside the program, for a host that cannot load a separate file.
 *
 * The text is the same module as `sqlite.wasm`, compressed with gzip and written in Base64. It adds 590 KB to a bundle.
 * The host needs `DecompressionStream`. `@okikio/opfs/sqlite/brotli` is smaller and needs a newer host. To embed it
 * another way, compress `sqlite.wasm` yourself and pass the bytes to `createWasmSqlite()`.
 *
 * Cloudflare Workers refuses to compile bytes. Import the `sqlite.wasm` file there.
 *
 * @module
 */
import { unpackWasm } from "../../../native/compressed.ts";
import { embedded } from "./bytes/gzip.ts";
import { createWasmSqlite, type SqliteMemoryEngine } from "./wasm.ts";

/** Unpacks the embedded module, checks its digest and starts SQLite. */
export async function createEmbeddedSqlite(): Promise<SqliteMemoryEngine> {
  return await createWasmSqlite(await unpackWasm(embedded));
}
