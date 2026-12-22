---
npm/@okikio/opfs: patch
---

Read LZ4 frames with external dictionaries.

Supply a resolver to read a frame that refers to preset bytes. The frame header checksum passes before the reader calls
the resolver. A tagged frame includes a numeric ID, which can be zero. For an untagged frame, the resolver receives
`undefined`, so the caller can supply a preset agreed out of band.

```ts
import { createLz4Decoder } from "@okikio/opfs/codec/lz4";

export async function readWithPreset(
  source: ReadableStream<Uint8Array>,
  dictionaries: ReadonlyMap<number, Uint8Array>,
) {
  const reader = createLz4Decoder(source, {
    dictionary: (id) => id === undefined ? undefined : dictionaries.get(id),
  });
  const bytes = new Uint8Array(await new Response(reader.stream).arrayBuffer());
  return { bytes, receipt: await reader.finished };
}
```

A missing tagged preset fails before block decoding. A wrong preset can produce a content-checksum failure after some
output has been released. When a frame has no content checksum, the calling application owns the integrity of its
dictionary selection. The reader snapshots the last 64 KiB of the returned buffer. Independent blocks use that snapshot
for each block, and linked blocks use it as the initial history before the normal 64 KiB window advances. Sequence
readers resolve a new preset for each modern member.

Use the TypeScript frame parser to select dictionaries. It can call native block kernels. Independent compressed blocks
can also run in transferable Workers, ordinary shared-buffer Workers, or shared Wasm lanes. Linked blocks consume
earlier output and run in order.
