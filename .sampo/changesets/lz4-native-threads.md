---
npm/@okikio/opfs: patch
---

Read a complete modern LZ4 frame with bounded native threads through the Node-API and C ABI adapters. The buffered
method returns owned output after verification and keeps linked frames sequential.

The buffered reader admits a bounded batch before native threads write disjoint output spans. It joins the workers and
checks the footer before returning owned bytes. Linked frames use the existing sequential reader.

```ts
import type { Native } from "@okikio/opfs/native/types";

export function decodeLz4(native: Native, source: Uint8Array, maxOutputBytes: number) {
  if (!native.readLz4FrameParallel) throw new TypeError("This native build has no LZ4 thread support.");
  return native.readLz4FrameParallel(source, maxOutputBytes, { workers: 2 }).bytes;
}
```

Pass a thread-enabled addon to `createNodeNative`. With C ABI, enable the optional symbol by passing
`{ lz4FrameParallel: true }` to `createFfiNative`. The managed adapters accept an output-capacity limit up to 64 MiB.
