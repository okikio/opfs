---
npm/@okikio/opfs: minor
---

Read a selected version of a native Alibaba Cloud OSS object through the new `@okikio/opfs/oss` subpath.

```ts
import { openOssSource } from "@okikio/opfs/oss";
import type { OssSourceOptionsType } from "@okikio/opfs/oss";

export async function preview(url: string, options: OssSourceOptionsType) {
  const source = await openOssSource(url, options);
  return source.read(0, Math.min(source.size, 4096));
}
```

The application supplies the virtual-hosted URL, signer and Fetch transport. Each read checks the range and revision
condition. Symbolic links are refused because their targets can change independently.
