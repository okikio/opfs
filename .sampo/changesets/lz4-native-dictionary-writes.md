---
npm/@okikio/opfs: minor
cargo/opfs-core: minor
---

Write independent LZ4 frames with presets through native bindings and Wasm workers.

Use the same preset option for portable and native independent frames. C ABI consumers enable `lz4WriteDictionary` when
opening the library. Node-API and private Wasm recognize the capability when built with the new entry points. A
thread-enabled C ABI or Node-API also accepts `nativeWorkers`.

```ts
import { createLz4Encoder } from "@okikio/opfs/codec/lz4";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function writeFrame(
  source: ReadableStream<Uint8Array>,
  destination: WritableStream<Uint8Array>,
  preset: Uint8Array,
) {
  using native = await createEmbeddedWasmNative();
  const writer = createLz4Encoder(source, {
    native,
    encoderBackend: "native",
    dictionary: { id: 0, bytes: preset },
  });
  await writer.stream.pipeTo(destination);
  return await writer.finished;
}
```

Private Wasm Worker lanes copy the preset once into each instance. Shared Wasm Worker lanes read one immutable preset in
their common arena. Decoders still need the same bytes.
