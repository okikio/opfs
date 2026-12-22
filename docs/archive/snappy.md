# Read a Snappy framed stream

Use the TypeScript reader to stream verified chunks from a stable source. This works with a borrowed Blob or a
byte-range source and does not require a native codec. Stop iteration to stop reading the source.

```ts
import { readSnappy } from "@okikio/opfs/archive/snappy";
import { createBlobSource } from "@okikio/opfs/source";

export async function inspect(file: Blob, signal: AbortSignal) {
  for await (const chunk of readSnappy(createBlobSource(file), { signal })) {
    console.log(chunk.byteLength);
  }
}
```

In Cargo, give `opfs_core::snappy::Frame` a stable borrowed slice and pass the same decoded scratch buffer on successive
calls. The frame reads one data chunk at a time. It retains only the source, cursor and remaining budgets. A returned
chunk borrows the scratch buffer until the caller finishes with it.

```rust
use opfs_core::snappy::{CHUNK_BYTES, Error, Frame, Limits};

pub fn inspect(wire: &[u8]) -> Result<usize, Error> {
    let mut frame = Frame::new(wire, Limits::default())?;
    let mut scratch = vec![0; CHUNK_BYTES];
    let mut bytes = 0;
    while let Some(chunk) = frame.next(&mut scratch)? {
        bytes += chunk.bytes.len();
    }
    Ok(bytes)
}
```

The frame validates the stream identifier, allows repeated identifiers, and skips padding and other optional chunks. A
mandatory unknown chunk fails the read. Each stored or compressed data chunk can decode to at most 64 KiB and must pass
its own masked CRC32C. A bad chunk leaves the scratch unverified and is never returned. With `Error::Capacity`, provide
a larger scratch buffer and retry. Earlier validated chunks remain valid if a later chunk fails.

The Rust limits apply to the complete supplied wire extent, total decoded bytes and number of chunk headers, including
skipped chunks. TypeScript applies byte and request budgets to its positional reads. A stream has no overall checksum or
terminal marker, so a clean end at a chunk boundary cannot establish whether any later chunks were omitted.

`opfs_core::snappy::decode_block` is the separate raw decoder for container formats that carry their own framing. It
checks the exact size and tag extents. The caller supplies any container-specific integrity check before publishing its
output. The selected native Cargo and WASI profiles reuse the scalar algorithm.

## Use the Rust chunk decoder from TypeScript

Pass a native backend to `readSnappy` to decode and verify each data chunk in Rust. The TypeScript reader still owns the
source, frame headers, cancellation and the aggregate work limits. The adapter returns owned bytes. If the supplied
backend lacks the chunk method, the reader uses the same portable TypeScript path.

```ts
import { readSnappy } from "@okikio/opfs/archive/snappy";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { createBlobSource } from "@okikio/opfs/source";

export async function inspect(file: Blob, signal: AbortSignal) {
  using native = await createEmbeddedWasmNative("scalar");
  for await (const chunk of readSnappy(createBlobSource(file), { native, signal })) {
    console.log(chunk.byteLength);
  }
}
```

The Node-API adapter exposes the chunk decoder when the addon supplies it. Use `{ snappy: true }` when opening a C ABI
library through `createFfiNative`. The [C header](../../crates/ffi/include/opfs_snappy.h) defines `opfs_snappy_chunk`
for direct callers. Pass the body starting with the four-byte masked CRC32C, chunk kind 0 or 1, and one destination with
the exact decoded length. The ABI preserves the destination on failure. The same symbol is available in file-backed, raw
embedded and gzip-embedded Wasm.

A dedicated Worker can open a private module using the same API. The verified Worker tests transfer the frame or borrow
immutable shared input and return owned chunks. Choose the shared-memory reader below when Workers should import one
Wasm linear memory.

## Read with shared Wasm Workers

Serve the chunk protocol in a dedicated module Worker.

```ts
import { serveSharedSnappyWorker } from "@okikio/opfs/native/shared";

serveSharedSnappyWorker(globalThis);
```

From a cross-origin-isolated browser page, give the reader a compiled shared Wasm module and a factory that creates a
fresh Worker for each lane. Open the Wasm from a raw asset with `compileSharedWasm` or load one of the raw or gzip
embedded artifacts with `compileEmbeddedSharedWasm`.

```ts
import { compileEmbeddedSharedWasm, readSharedSnappy } from "@okikio/opfs/native/shared";
import { createBlobSource } from "@okikio/opfs/source";

export async function inspectShared(file: Blob, signal: AbortSignal) {
  const module = await compileEmbeddedSharedWasm("simd", "gzip");
  for await (
    const chunk of readSharedSnappy(createBlobSource(file), {
      module,
      signal,
      workers: 2,
      createWorker: () => new Worker(new URL("./snappy.worker.ts", import.meta.url), { type: "module" }),
    })
  ) console.log(chunk.byteLength);
}
```

Use one to four Workers. Each lane has its own stack, thread-local storage, and bounded input and output spans. The host
admits at most one chunk per lane, then waits for output in frame order. Even when a later chunk verifies first, the
reader yields the earlier chunk first. Each yielded result owns its bytes and can outlive the arena.

Early return, source failure, or abort retires the operation's Workers and discards its memory. Use the signal to stop a
pending iteration. The caller still owns the source, and any uncooperative source read may finish after retirement.
Read-ahead can charge work for a chunk that the consumer never receives. The next operation creates fresh memory. The
caller can set `replyTimeoutMs` to limit each request's wait. The default is 30 seconds.

Native scoped-thread scheduling and Snappy-specific SIMD acceleration remain separate catalog obligations.

[Snappy framing format](https://github.com/google/snappy/blob/1.2.2/framing_format.txt) ·
[Raw Snappy format](https://github.com/google/snappy/blob/1.2.2/format_description.txt)
