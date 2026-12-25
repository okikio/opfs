---
npm/@okikio/opfs: minor
---

### Open SQLite on hosts that do not have it

`createSqliteDriver()` takes a connected SQLite database, but a browser, a Cloudflare Worker and some small runtimes have
none to connect. `@okikio/opfs/sqlite` now opens one. You name the engines in your order, and it uses the first one that
the host can start:

```ts
import { getHostSqlite, openSqlite } from "@okikio/opfs/sqlite";
import { createEmbeddedSqlite } from "@okikio/opfs/sqlite/embedded";

using database = await openSqlite(":memory:", [getHostSqlite, createEmbeddedSqlite]);
console.log(database.prepare("SELECT 40 + 2 AS answer").get()); // { answer: 42 }
```

The package has SQLite 3.55.0 as a separate Wasm file (`sqlite/wasm`), as text inside the bundle (`sqlite/embedded`), as
plain JavaScript for hosts without WebAssembly (`sqlite/script`), and as source for a Node-API addon (`sqlite/node`) and
an FFI library (`sqlite/ffi`). `sqlite/cloudflare` adapts D1 and the database of a Durable Object. A bundle holds only the
engines that you import.

The Wasm and JavaScript engines keep a database in memory and refuse file paths. Use `save()` and `restore()` to keep one.
The installed package grows by 3.5 MB. No prebuilt addon or library is on npm yet.
