---
npm/@okikio/opfs: minor
cargo/opfs-core: minor
---

Write linked LZ4 frames with a bounded plaintext history window.

Select `blockMode: "linked"` to let a block refer to the previous block's plaintext. Stored blocks contribute history
too. The default still writes independent blocks. A preset dictionary supplies the initial window, then decoded bytes
replace it as the frame progresses.

```ts
import { createLz4Encoder } from "@okikio/opfs/codec/lz4";

export async function writeLinked(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
) {
  const writer = createLz4Encoder(source, { blockMode: "linked" });
  await writer.stream.pipeTo(destination);
  return await writer.finished;
}
```

This option also works with native and Wasm Worker writers. In Rust, call `FrameEncoder::new_linked`,
`FrameEncoder::owned_linked`, or `ParallelFrameEncoder::linked` and pass an empty preset when the frame needs no
dictionary.
