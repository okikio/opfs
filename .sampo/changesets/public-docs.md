---
npm/@okikio/opfs: patch
---

Every public symbol now has TSDoc, so each page on JSR describes each field and option. `mise run check:docs` now checks
every export entry, not only the root entry.

Some public types referred to schemas and types that had no public name. These now have names and are exported, so your
editor and JSR can show them:

| Export key                    | New names                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------- |
| `@okikio/opfs/glacier`        | `GlacierHashSchema`, `GlacierIdSchema`, `GlacierMarkerSchema`, `GlacierSizeSchema`    |
| `@okikio/opfs/redis`          | `RedisPersistSchema`, `RedisKeepSchema`, `RedisRelativeSchema`, `RedisAbsoluteSchema` |
| `@okikio/opfs/memcached`      | `MemcachedRelativeSchema`, `MemcachedAbsoluteSchema`                                  |
| `@okikio/opfs/archive/ocfl`   | `OcflInventorySchema`, `OcflVersionSchema`, `OcflUserSchema`                          |
| `@okikio/opfs/plan`           | `ResolvedPlanInputType` and the read, write, copy and move forms                      |
| `@okikio/opfs/content/unixfs` | `UnixfsBaseType`                                                                      |
| `@okikio/opfs/client/request` | `RequestAttemptType`                                                                  |

For example, you can now check one Redis expiry form by itself:

```ts
import { RedisRelativeSchema } from "@okikio/opfs/redis";

RedisRelativeSchema.parse({ kind: "relative", milliseconds: 60_000 });
```

No behavior changes. Public types that come from Zod, such as `ZodObject`, stay Zod types.
