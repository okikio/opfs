# Open SQLite on any host

A library that needs SQLite meets a different problem on each host. Node.js, Deno and Bun have it inside. A browser does
not. Cloudflare Workers has a module with the right name that never starts, and it also refuses to compile Wasm bytes.
Some hosts have no WebAssembly at all.

`@okikio/opfs/sqlite` gives one connection for all of them. You name the engines that you want, in your order. It uses
the first one that this host can start.

```ts
import { getHostSqlite, openSqlite } from "@okikio/opfs/sqlite";
import { createEmbeddedSqlite } from "@okikio/opfs/sqlite/embedded";

using database = await openSqlite(":memory:", [getHostSqlite, createEmbeddedSqlite]);
database.prepare("CREATE TABLE notes (title TEXT)").run();
database.prepare("INSERT INTO notes VALUES (?)").run("Saved");
console.log(database.prepare("SELECT title FROM notes").get()); // { title: "Saved" }
```

A bundle holds only the engines that you import. Importing an entry starts nothing and reads no global.

## Choose an engine

| Your host                               | Engine                                        | Adds to a bundle | Opens files |
| --------------------------------------- | --------------------------------------------- | ---------------- | ----------- |
| Node.js, Deno, Bun                      | `getHostSqlite` from `sqlite`                 | nothing          | yes         |
| WebAssembly, with a separate file       | `createWasmSqlite` from `sqlite/wasm`         | a 1.06 MB file   | no          |
| WebAssembly, and everything in one file | `createEmbeddedSqlite` from `sqlite/embedded` | 590 KB of text   | no          |
| The same, on a host that reads Brotli   | `createBrotliSqlite` from `sqlite/brotli`     | 464 KB of text   | no          |
| No WebAssembly and no native code       | `createScriptSqlite` from `sqlite/script`     | 1.8 MB of code   | no          |
| Only Node-API, such as Electron         | `loadNodeSqlite` from `sqlite/load`           | a native addon   | yes         |
| Only FFI                                | `loadFfiSqlite` from `sqlite/load`            | a native library | yes         |
| Cloudflare Workers                      | `sqlite/cloudflare`, or `sqlite/wasm`         | nothing          | no          |

All of them except the first and the last are the same SQLite, 3.55.0, from `crates/sqlite`. The host's engine has the
host's version. On Node.js, FFI needs 26.1 or later; the other engines run on Node.js 22 too.

`openSqlite()` moves on when an engine is not there, does not start, or has no files while your path names one. It does
not move on when an engine starts and then cannot open the path. Another engine would only hide a wrong path or a
missing permission.

## Keep a database that is in memory

The Wasm and JavaScript engines have no files. They refuse every path except `:memory:`, because your data would be gone
without a sign. Copy the whole database out, and back in later:

```ts
import { createScriptSqlite } from "@okikio/opfs/sqlite/script";

const engine = createScriptSqlite();
using first = engine.open();
first.prepare("CREATE TABLE notes AS SELECT 'Saved' AS title").run();
const bytes = first.save(); // the bytes of a normal SQLite file

using second = engine.open();
second.restore(bytes);
console.log(second.prepare("SELECT title FROM notes").get()); // { title: "Saved" }
```

Save the bytes with any `FileSystem` of this package. Each `save()` copies everything, so this suits small databases. An
engine that writes each page to browser OPFS needs a SQLite VFS, and this package does not have one yet.

## Install the native files

Add `@opfs/native` to your project, at the same version as `@okikio/opfs`. While both are in beta, that is
`npm install @okikio/opfs@beta @opfs/native@beta`; without `@beta` you can get an empty placeholder. npm, pnpm, Bun and
Deno then install one package with the files for your platform: Linux with glibc 2.34 or later, Linux with musl
(Alpine), macOS and Windows, each on x64 and arm64.

```ts ignore
import { openSqlite } from "@okikio/opfs/sqlite";
import { loadFfiSqlite, loadNodeSqlite } from "@okikio/opfs/sqlite/load";

using database = await openSqlite("jobs.sqlite", [loadNodeSqlite, loadFfiSqlite]);
```

For your own build, give the path: `loadNodeSqlite("/opt/sqlite.node")`. Node-API is stable. FFI is experimental in
Node.js and Bun, so put it after Node-API. When you load the files another way, such as inside an Electron archive, pass
the addon to `createNodeSqlite()` or the path to `createFfiSqlite()`.

React Native has neither Node-API nor these files. Use the SQLite module of your app there, or `sqlite/script`.

## Load the Wasm module your way

`createWasmSqlite()` takes a compiled `WebAssembly.Module`, the bytes, or a `Response`. The module imports nothing.

- **Cloudflare Workers** needs the module as a separate file: `import module from "@okikio/opfs/sqlite/sqlite.wasm"`.
- **A bundler** can copy the file: `fetch(new URL(import.meta.resolve("@okikio/opfs/sqlite/sqlite.wasm")))`.
- **One file for everything** is text in your bundle. The same module has these sizes:

  | Entry             | Format            | Size   | The host needs                  |
  | ----------------- | ----------------- | ------ | ------------------------------- |
  | `sqlite/embedded` | gzip, then Base64 | 590 KB | `DecompressionStream("gzip")`   |
  | `sqlite/brotli`   | Brotli, then Z85  | 464 KB | `DecompressionStream("brotli")` |

  Node.js, Deno and Bun read Brotli this way. Chrome 159 does not, so use `sqlite/embedded` for the browser.

  Z85 is an Ascii85 alphabet that needs no escapes in a JavaScript string. A web server usually compresses the bundle
  again, which removes most of the difference. Choose one: two entries put the module in your bundle two times.
- **SIMD** is the separate file `@okikio/opfs/sqlite/sqlite-simd.wasm`. A host without SIMD refuses it, so name the
  plain file after it in `openSqlite()`. In our tests, SQLite was not faster with it on inserts, an index, a text
  search, a grouped sum or single reads. Measure your own work before you choose it.

Plain JavaScript gives the same answers about ten times slower. Use it as the last choice.

## Use it on Cloudflare Workers

D1 is a database service that a Worker calls. A Durable Object is a small server with a name, and each one has its own
private SQLite database. Cloudflare opens both, so there is no engine to choose:

```ts ignore
import { createD1Database, createObjectDatabase } from "@okikio/opfs/sqlite/cloudflare";

const shared = createD1Database(env.DB); // in a Worker; every answer is a promise
const own = createObjectDatabase(this.ctx.storage.sql); // in a Durable Object; answers come at once
```

Neither lets SQL start a transaction with `BEGIN`.

## Give the connection to other code

The connection has the `prepare()` contract of `node:sqlite`: `all()`, `get()` and `run()` with positional values.

- `createSqliteDriver(database)` keeps files in its rows.
- `@okikio/storage/queue/sqlite` keeps a work queue in it.
- Any library that takes a connected `node:sqlite` database, and uses only these methods, can take it.

## Know the limits

- A statement string holds one statement. A second one is an error, because `node:sqlite` would ignore it silently.
- An integer that a JavaScript number cannot hold is an error, and not a rounded number. Read it as text with `CAST`.
- An error has `errcode`, SQLite's extended result code. Its low byte is the primary code, such as 5 for a busy file.
- `localtime` is UTC in the Wasm and JavaScript engines.
- Deno's built-in engine ends a text value at its first NUL character. The package's engines keep it.

## Change the engine

`mise run build:sqlite` compiles `crates/sqlite` and writes both Wasm files, `bytes/` and `module.js`. It needs `clang`
with a WebAssembly target. `mise run check:sqlite` fails when the source changed after the last build, or when the
shipped files do not match. It compiles the source again and runs a statement, but it does not compare the new bytes
with the shipped ones: each version of `clang` writes different code.

`mise run build:native` builds the addon and the library for your machine. `mise run build:addon` builds their npm
packages. On Linux it also needs Docker, because the Alpine files are built and tested in an Alpine container.
