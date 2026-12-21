---
npm/@okikio/opfs: minor
---

Parse and write plain CDXJ index lines through `@okikio/opfs/archive/wacz/cdxj`.

```ts
import { parseCdxj } from "@okikio/opfs/archive/wacz/cdxj";

export function captureLocation(index: string, url: string) {
  return parseCdxj(index).find((row) => row.url === url);
}
```

The result tells the application which WARC file and byte extent to use. Resolve that filename against application-owned
archive members. A matching index line does not verify the bytes at its location.
