---
npm/@okikio/opfs: minor
---

Read zlib and raw DEFLATE with Web Streams in restricted runtimes. XAR retains the same TOC and member limits when host
decompression is unavailable.

```ts
import { decompressStream } from "@okikio/opfs/codec/native";

export function decodeZlib(input: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  return decompressStream(input, "deflate", {
    maxSourceBytes: 2 * 1024 * 1024,
    maxDecodedBytes: 8 * 1024 * 1024,
    maxOutputBytes: 8 * 1024 * 1024,
  });
}
```

Drain the returned stream to EOF to verify the zlib trailer. XAR does this before returning even a small selection from
a compressed member.
