---
npm/@okikio/opfs: minor
---

The built-in Drizzle driver and adapter have been removed. Applications can use the direct SQLite adapter for files
stored as SQLite records, or supply their own record backend through `defineRecordDriver` and `createRecordAdapter`.

For a new SQLite mount, supply the native SQLite connection. The application owns that connection and closes it after
the filesystem closes.

```ts
import { DatabaseSync } from "node:sqlite";
import { createFileSystem } from "@okikio/opfs";
import { createSqliteAdapter } from "@okikio/opfs/adapter/sqlite";

const database = new DatabaseSync("files.sqlite");
try {
  const files = createFileSystem(await createSqliteAdapter(database), { disposeAdapter: true });
  try {
    await files.writeFile("/example.txt", new TextEncoder().encode("stored in SQLite"));
  } finally {
    await files.close();
  }
} finally {
  database.close();
}
```

Existing Drizzle tables keep their layout. To read them after upgrading, supply a record backend that preserves that
layout, or migrate their records explicitly before opening them with the direct SQLite adapter.

An application-owned backend can map file metadata and body storage to separate tables or services. Report the
operations and guarantees that the backend implements. For an SQL searchable index over objects, keep byte ranges and
publication in the object driver and store object identities and revisions in the index.
