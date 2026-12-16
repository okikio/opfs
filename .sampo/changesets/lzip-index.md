---
npm/@okikio/opfs: minor
---

Index concatenated version 1 Lzip members and read a selected member with its own CRC32 check.

```ts
import { openLzip } from "@okikio/opfs/archive/lzip";
import type { ByteSourceType } from "@okikio/opfs/source";

export async function readLastMember(source: ByteSourceType) {
  const archive = await openLzip(source);
  return archive.read(archive.members.length - 1);
}
```

Opening walks the member headers and trailers without decoding payloads. The reported decoded sizes are declarations
from the trailers. Read a member to verify its size, end marker, and CRC32. The source remains caller-owned.
