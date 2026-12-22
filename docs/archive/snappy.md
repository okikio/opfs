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
output. The selected native Cargo and WASI profiles reuse the scalar algorithm. Native bindings, browser Wasm, and
parallel chunk scheduling are separate catalog obligations.

[Snappy framing format](https://github.com/google/snappy/blob/1.2.2/framing_format.txt) ·
[Raw Snappy format](https://github.com/google/snappy/blob/1.2.2/format_description.txt)
