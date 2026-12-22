---
npm/@okikio/opfs: patch
---

Use the bounded LZ4 stream with an admission-capable native backend or a dedicated shared Wasm Worker. Stream work and
terminal checksum receipts remain available through finished.

Opt in when the host can run Wasm and the application wants the native frame parser. The reader still charges the
caller's shared ledger before expanding a block and reports checksum completion only after EOF.

```ts
import { createFormatLedger, createLz4Decoder } from "@okikio/opfs/codec/lz4";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function readLz4(source: ReadableStream<Uint8Array>) {
  using native = await createEmbeddedWasmNative();
  const ledger = createFormatLedger({ maxDecodedBytes: 8 * 1024 * 1024 });
  const decoder = createLz4Decoder(source, { native, frameBackend: "native", ledger });
  const bytes = await new Response(decoder.stream).arrayBuffer();
  return { bytes, result: await decoder.finished };
}
```

For browser offloading, run `serveSharedLz4Worker` in a dedicated module Worker and create the stream with
`createSharedLz4Decoder` from `@okikio/opfs/native/shared`. See
[the LZ4 guide](docs/codec/lz4.md#choose-where-a-stream-decodes) for both sides of the Worker setup and the isolation
requirement.
