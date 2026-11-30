---
npm/@okikio/opfs: minor
---

**Breaking:** the adapter, file driver and file backend method `createDir()` is now `mkdir()`, the same name as the
`FileSystem` method that calls it. A custom adapter or backend must rename its method. The policy types of three entries
now carry their owner's name: `NetlifyPolicyType`, `OrcPolicyType` and `ParquetPolicyType`.

```ts
import type { Adapter } from "@okikio/opfs/adapter";

/** Creates one directory through any adapter. */
export async function folder(adapter: Adapter, path: string): Promise<void> {
  await adapter.mkdir(path);
}
```
