---
npm/@okikio/opfs: patch
---

Native LZ4 frame readers can pause before expanding a block so callers can reserve its exact decoded size against a
shared budget.

Use `offer` when several decoders share an output budget. Reserve the extent reported by an `"admit"` receipt before
sending the grant. If the reserve operation throws, disposal releases the paused frame. The original `step` method
continues to admit blocks against its own limits.

```ts
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function decodeLz4(wire: Uint8Array, reserveDecodedBytes: (size: number) => void) {
  using native = await createEmbeddedWasmNative();
  if (!native.createLz4FrameDecoder) throw new TypeError("This Wasm build lacks the LZ4 frame reader.");
  using frame = native.createLz4FrameDecoder({ maxSourceBytes: wire.length });
  if (!frame.offer) throw new TypeError("This Wasm build lacks LZ4 block admission.");
  const chunks: Uint8Array[] = [];
  let read = 0;
  let grant: number | undefined;
  while (true) {
    const end = Math.min(wire.length, read + 65536);
    const receipt = frame.offer(wire.subarray(read, end), 65536, end === wire.length, grant);
    read += receipt.read;
    if (receipt.bytes.length) chunks.push(receipt.bytes);
    if (receipt.status === "done") return chunks;
    grant = undefined;
    if (receipt.status === "admit") {
      reserveDecodedBytes(receipt.decodedBlockBytes);
      grant = receipt.decodedBlockBytes;
    }
  }
}
```

For C ABI consumers, pass `{ lz4FrameAdmission: true }` to `createFfiNative`.
