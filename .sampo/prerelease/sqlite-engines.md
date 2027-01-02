---
npm/@okikio/opfs: minor
---

### Open SQLite on hosts that do not have it

`createSqliteDriver()` takes a connected SQLite database, but a browser, a Cloudflare Worker and some small runtimes
have none to connect. `@okikio/opfs/sqlite` now opens one. You name the engines in your order, and it uses the first one
that the host can start:

```ts
import { getHostSqlite, openSqlite } from "@okikio/opfs/sqlite";
import { createEmbeddedSqlite } from "@okikio/opfs/sqlite/embedded";

using database = await openSqlite(":memory:", [getHostSqlite, createEmbeddedSqlite]);
console.log(database.prepare("SELECT 40 + 2 AS answer").get()); // { answer: 42 }
```

The package has SQLite 3.55.0 in these forms, and a bundle holds only the ones that you import:

- a separate Wasm file, plain or with SIMD (`sqlite/wasm`)
- text inside the bundle, as gzip (`sqlite/embedded`) or the smaller Brotli (`sqlite/brotli`)
- plain JavaScript for hosts without WebAssembly (`sqlite/script`)
- a Node-API addon and an FFI library, prebuilt in `@okikio/opfs-native` (`sqlite/load`)

`@okikio/opfs-native` now also has packages for Alpine Linux and for Windows on Arm. `sqlite/cloudflare` adapts D1 and
the database of a Durable Object.

The Wasm and JavaScript engines keep a database in memory and refuse file paths. Use `save()` and `restore()` to keep
one. The installed package grows by 5 MB.
