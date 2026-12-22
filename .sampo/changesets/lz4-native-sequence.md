---
npm/@okikio/opfs: patch
---

Decode LZ4 sequences through native C ABI, Node-API and private Wasm.

Choose `sequenceBackend: "native"` to run member parsing, checksum validation and block decoding in the Rust reader. The
public stream still owns the input and grants each block against its work budget. The original portable reader remains
the default. A C ABI consumer can opt into the new symbols with `{ lz4Sequence: true }`; the addon and private Wasm
loaders detect support from the artifact.

```ts
import { createLz4SequenceDecoder } from "@okikio/opfs/codec/lz4";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function unpack(input: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  using native = await createEmbeddedWasmNative();
  const reader = createLz4SequenceDecoder(input, {
    native,
    sequenceBackend: "native",
    maxFrames: 64,
  });
  const output = new Uint8Array(await new Response(reader.stream).arrayBuffer());
  if ((await reader.finished).status !== "complete") throw new Error("LZ4 decoding stopped before EOF.");
  return output;
}
```
