---
npm/@okikio/opfs: minor
---

Preview a native QingStor object through `@okikio/opfs/qingstor`. The application provides its Fetch transport and
native header signer.

```ts
import { openQingStorSource } from "@okikio/opfs/qingstor";
import type { QingStorSourceOptionsType } from "@okikio/opfs/qingstor";

export async function preview(url: string, options: QingStorSourceOptionsType) {
  const source = await openQingStorSource(url, options);
  return source.read(0, Math.min(source.size, 4096));
}
```

Include `version_id` in the object URL for a historical revision. A range needs an exact extent, a matching ETag
condition, and confirmation of the selected version. The caller can reopen the source after a stale revision or choose a
different version.
