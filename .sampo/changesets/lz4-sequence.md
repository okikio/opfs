---
npm/@okikio/opfs: patch
---

Decode concatenated modern LZ4 members and discard skippable payloads under one sequence-wide work budget.

Use the sequence reader when an upstream tool writes several LZ4 frames to one stream. It emits modern members in order,
checks each member's checksums, and counts skippable members toward the frame limit as it discards their payloads. The
same source and decoded budgets apply from the first member through physical EOF.

```ts
import { createLz4SequenceDecoder } from "@okikio/opfs/codec/lz4";

export async function readLz4Sequence(input: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = createLz4SequenceDecoder(input, { maxFrames: 32, maxDecodedBytes: 16 * 1024 * 1024 });
  const output = new Uint8Array(await new Response(reader.stream).arrayBuffer());
  if ((await reader.finished).status !== "complete") throw new Error("LZ4 decoding stopped before EOF.");
  return output;
}
```

Use `createParallelLz4SequenceDecoder` to send independent compressed blocks to dedicated Workers. Shared-buffer workers
can reuse their slots across multiple members and grow the buffers when a later member requires it.
