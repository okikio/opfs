---
npm/@okikio/opfs: minor
---

Read single-member gzip streams on hosts without `DecompressionStream`. The TypeScript decoder checks an optional header
CRC and validates CRC32 and ISIZE at EOF. This also enables gzip-compressed TAR scans and nested package inspection in
restricted runtimes.

```ts
import { decompressStream } from "@okikio/opfs/codec/native";

export async function readGzipText(input: ReadableStream<Uint8Array>): Promise<string> {
  const output = decompressStream(input, "gzip", {
    maxSourceBytes: 1024 * 1024,
    maxDecodedBytes: 4 * 1024 * 1024,
    maxOutputBytes: 4 * 1024 * 1024,
  });
  return await new Response(output).text();
}
```

Reading to EOF verifies the trailer. Cancelling the stream stops the read and leaves the remaining integrity check
pending. The fallback requires Web Streams.
