---
npm/@okikio/opfs: patch
---

Write interoperable modern LZ4 frames from a byte stream.

Use `createLz4Encoder` to stream plaintext into one modern LZ4 frame with independent blocks and checksums. The encoder
compresses a block when the encoded bytes are smaller and otherwise stores it. Select `strategy: "stored"` when match
search is unnecessary.

```ts
import { createLz4Encoder } from "@okikio/opfs/codec/lz4";

export async function saveLz4(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
  contentSize: number,
) {
  const encoder = createLz4Encoder(source, { contentSize });
  await encoder.stream.pipeTo(destination);
  const receipt = await encoder.finished;
  if (receipt.status !== "complete") throw new Error("LZ4 output stopped before the footer.");
  return receipt;
}
```

The supplied content size must match the complete plaintext. Completion follows footer delivery and producer cleanup. A
destination may hold a prefix after cancellation or failure.
