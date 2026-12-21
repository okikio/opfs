---
npm/@okikio/opfs: patch
---

Decode one modern LZ4 frame through the native frame adapter. C ABI, Node-API and Wasm share bounded staging, linked
history and checksum receipts. The Web Streams reader remains available for managed sources.

```ts
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function unpackLz4(wire: Uint8Array) {
  using native = await createEmbeddedWasmNative();
  if (!native.createLz4FrameDecoder) throw new TypeError("This Wasm build lacks the LZ4 frame reader.");
  using frame = native.createLz4FrameDecoder({ maxSourceBytes: wire.length, maxDecodedBytes: 4 * 1024 * 1024 });
  let read = 0;
  const bytes: Uint8Array[] = [];
  while (true) {
    const end = Math.min(read + 65536, wire.length);
    const step = frame.step(wire.subarray(read, end), 65536, end === wire.length);
    read += step.read;
    if (step.bytes.length) bytes.push(step.bytes);
    if (step.status === "done") return bytes;
  }
}
```

For C ABI consumers, opt in with `createFfiNative(library, host, { lz4Frame: true })`. Cargo consumers can borrow
scratch with `opfs_core::lz4::FrameDecoder::new` or use `FrameDecoder::owned` with the alloc feature.
