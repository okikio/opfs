---
npm/@okikio/opfs: minor
---

Read and verify a buffered BinHex fork range through Node-API, C ABI or Wasm.

```ts
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function resourcePrefix(attachment: Uint8Array) {
  using native = await createEmbeddedWasmNative();
  return native.readBinHex(attachment, "resource", 0, 32);
}
```

A default resource read verifies the preceding data fork, the full resource fork and the terminal framing before
returning the selected bytes. See the [BinHex guide](docs/archive/binhex.md) for the buffered limits and producer
compatibility options. Pass `{ verify: false }` for a partial selection with explicit pending integrity evidence.
