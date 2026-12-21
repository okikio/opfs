---
npm/@okikio/opfs: minor
---

Read selected ranges of a native Volcengine TOS object with a caller-owned signer and Fetch transport.

```ts
import { openTosSource } from "@okikio/opfs/tos";
import type { TosSourceOptionsType } from "@okikio/opfs/tos";

export async function preview(url: string, options: TosSourceOptionsType) {
  const source = await openTosSource(url, options);
  return source.read(0, Math.min(source.size, 4096));
}
```

The signer receives the exact version selector, range, and revision condition. A response for another version or a
different extent is refused before bytes reach the caller. This option covers native object reads.
