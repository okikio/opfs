---
npm/@okikio/opfs: minor
---

Read bounded S3 ranges with an owned byte buffer and source revision through the Rust-backed S3 adapter.

```ts
import { createS3Client } from "@okikio/opfs/s3";
import { readS3Range } from "@okikio/opfs/s3/rust";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

export async function preview(client: ReturnType<typeof createS3Client>, key: string) {
  using rust = await createEmbeddedWasmNative();
  return await readS3Range(client, rust, key, 0, 4096);
}
```

The S3 client supplies authentication and HTTP transport. The adapter checks the range response against the ETag
observed during HEAD and returns the bytes only after receiving the complete selected range. Reads that reach EOF return
the available bytes. See [the Rust S3 guide](docs/provider/s3-rust.md) for the native and Wasm options.
