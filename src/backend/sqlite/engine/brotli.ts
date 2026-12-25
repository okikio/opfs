/**
 * SQLite as the smallest text, for a host that cannot load a separate file and can read Brotli.
 *
 * The text is `sqlite.wasm`, compressed with Brotli and written in Z85, an Ascii85 alphabet that needs no escapes in a
 * JavaScript string. It adds 464 KB to a bundle, and `@okikio/opfs/sqlite/embedded` adds 590 KB.
 *
 * The host needs `DecompressionStream("brotli")`. Node.js, Deno and Bun have it, and Chrome 159 does not. A host without
 * it throws, and `openSqlite()` moves on to your next
 * engine:
 *
 * ```ts ignore
 * using database = await openSqlite(":memory:", [getHostSqlite, createBrotliSqlite, createScriptSqlite]);
 * ```
 *
 * Do not add `createEmbeddedSqlite` to the same bundle, because then you ship the module two times.
 *
 * @module
 */
import { unpackWasm } from "../../../native/compressed.ts";
import { decodeZ85 } from "../../../native/z85.ts";
import { embedded } from "./bytes/brotli.ts";
import { createWasmSqlite, type SqliteMemoryEngine } from "./wasm.ts";

/** Unpacks the embedded module, checks its digest and starts SQLite. */
export async function createBrotliSqlite(): Promise<SqliteMemoryEngine> {
  const packed = decodeZ85(embedded.brotli, embedded.packed);
  return await createWasmSqlite(await unpackWasm(embedded, { bytes: packed, format: "brotli" }));
}
