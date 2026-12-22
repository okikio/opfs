---
npm/@okikio/opfs: minor
---

Read legacy, modern and skippable LZ4 members from one stream with an explicit option. The decoded stream keeps member
order. The receipt counts completed legacy members in `legacyFrames`, while all members share the same work limits.

```ts
import { createLz4SequenceDecoder } from "@okikio/opfs/codec/lz4";

export async function decode(input: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = createLz4SequenceDecoder(input, { allowLegacy: true, maxFrames: 16 });
  const bytes = new Uint8Array(await new Response(reader.stream).arrayBuffer());
  await reader.finished;
  return bytes;
}
```

Transfer Workers, ordinary shared-buffer Workers and Workers sharing Wasm linear memory can reuse their block lanes
across legacy and modern members. `sequenceBackend: "native"` can also read legacy members through Node-API and
supported Wasm and C ABI builds. Use `lz4MixedSequence: true` when loading a C ABI library with `createFfiNative`.
