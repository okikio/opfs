---
npm/@okikio/opfs: minor
cargo/opfs-core: minor
---

Resolve external dictionaries through native LZ4 frame and sequence readers.

Pass a dictionary resolver to a governed native frame or sequence decoder. The host receives each modern member's
dictionary ID only after the descriptor has passed verification. It can supply the dictionary bytes, including an
explicit empty preset, before block admission begins.

```ts
import { createLz4Decoder } from "@okikio/opfs/codec/lz4";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function readWithDictionary(source: ReadableStream<Uint8Array>, preset: Uint8Array) {
  using native = await createEmbeddedWasmNative();
  const reader = createLz4Decoder(source, {
    native,
    frameBackend: "native",
    dictionary: (id) => id === 0x1234ab78 ? preset : undefined,
  });
  const bytes = new Uint8Array(await new Response(reader.stream).arrayBuffer());
  return { bytes, receipt: await reader.finished };
}
```

For C ABI readers, also enable `lz4Dictionary` when opening the library. In Rust, use `offer_dictionary_request` and
`provide_dictionary` when the host resolves dictionaries between calls.
