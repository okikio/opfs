---
npm/@okikio/opfs: patch
---

Write LZ4 frames with dedicated TypeScript Workers.

Use `createParallelLz4Encoder` when a dedicated Worker can do the match search while the calling thread drains earlier
blocks. Each Worker owns its matcher. The caller keeps the frame header, checksums, and footer in one ordered stream.

```ts
// lz4.worker.ts
import { serveLz4EncodeWorker } from "@okikio/opfs/codec/lz4";

serveLz4EncodeWorker(self);
```

```ts
// lz4.ts
import { createParallelLz4Encoder } from "@okikio/opfs/codec/lz4";

export async function saveLz4(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
) {
  const writer = createParallelLz4Encoder(source, {
    createWorker: () => new Worker(new URL("./lz4.worker.ts", import.meta.url), { type: "module" }),
    workers: 2,
    transport: "transfer",
  });
  try {
    await writer.stream.pipeTo(destination);
    return await writer.finished;
  } catch (reason) {
    await writer.stream.cancel(reason).catch(() => {});
    throw reason;
  }
}
```

Use the worker URL emitted by your bundler or server. The factory supplies a fresh trusted Worker per slot, and the
encoder terminates each Worker at EOF, on cancellation, or on failure. The limit is four slots, with one block per slot,
and each request defaults to a 30-second reply deadline. With the default transfer mode, the encoder transfers an owned
plaintext buffer; it never detaches the producer's buffer. For an isolated browser context, set `transport: "shared"` to
reuse two block-sized `SharedArrayBuffer` spans per Worker. The caller copies the selected payload into an owned packet
before publishing output and reuses the slot only after reading the reply. When using `strategy: "stored"`, the stream
skips match search and creates no Workers.
