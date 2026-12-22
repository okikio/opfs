---
npm/@okikio/opfs: minor
cargo/opfs-core: minor
---

Write independent LZ4 frames with preset dictionaries.

Supply `dictionary: { bytes, id }` to the portable TypeScript writer. It snapshots the last 64 KiB once before reading
the source. The same preset initializes each independent block. An optional numeric ID is stored in the frame
descriptor, including zero. Pass the same bytes to the receiving reader.

```ts
import { createLz4Encoder } from "@okikio/opfs/codec/lz4";

export async function writeLz4(
  input: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
  preset: Uint8Array,
) {
  const writer = createLz4Encoder(input, {
    dictionary: { bytes: preset, id: 0x1234ab78 },
  });
  await writer.stream.pipeTo(destination);
  return await writer.finished;
}
```

Use the same option with the portable Worker writer for transfer and shared-buffer lanes. Rust supports borrowed or
owned streams, complete buffers with scoped threads, and incremental native-threaded writes with `EncodeDictionary`.
