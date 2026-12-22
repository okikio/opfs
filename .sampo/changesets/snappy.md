---
npm/@okikio/opfs: minor
---

Read Snappy framed files one checked block at a time with `@okikio/opfs/archive/snappy`.

```ts
import { readSnappy } from "@okikio/opfs/archive/snappy";
import { createBlobSource } from "@okikio/opfs/source";

export async function inspect(file: Blob, signal: AbortSignal) {
  for await (const block of readSnappy(createBlobSource(file), { signal })) {
    console.log(block.byteLength);
  }
}
```

The reader checks CRC32C before returning each block and keeps decoded blocks within 64 KiB. Earlier blocks remain
usable if a later block fails. The format has no terminal checksum, so it cannot detect truncation exactly at a chunk
boundary.

Cargo consumers can use `opfs_core::snappy::Frame` to read verified chunks with reusable scratch space. The
[Snappy guide](docs/archive/snappy.md) shows the frame reader and explains the separate raw block decoder.

Pass a Node-API, C ABI or Wasm backend as `{ native }` to use Rust for each verified chunk while keeping the portable
range reader. Open the C library with `{ snappy: true }`. File-backed, raw embedded and gzip-embedded Wasm all supply
the same chunk decoder. Earlier backends without that decoder continue to use TypeScript.

Use `readSharedSnappy` with up to four dedicated Workers when the browser can share Wasm memory. Each lane verifies one
chunk at a time, while the range reader publishes verified chunks in frame order. The
[Snappy guide](docs/archive/snappy.md#read-with-shared-wasm-workers) shows the Worker service and caller setup.

Use `readSnappyParallel` on a threaded Node-API or C ABI build for a complete buffered frame. It verifies independent
chunks in up to four native lanes and exposes the output only after all started lanes join. The Cargo caller-buffer
entrypoint is `decode_frame_parallel`.

Native SIMD and Wasm SIMD builds accelerate long copies of short repeating byte sequences. Native builds use hardware
CRC32C when the selected CPU target provides it. All builds verify the same frame checksum.

Write framed Snappy from a stable Blob or byte-range source with `writeSnappy`. The iterator yields owned wire packets.
Set `strategy: "stored"` to skip match search while retaining the same checksums and chunk boundaries. The
[writer example](docs/archive/snappy.md#write-a-snappy-frame-from-typescript) shows how to write packets to a file.

Cargo consumers can use `opfs_core::snappy::Writer` with caller-owned buffers or `write_chunk` when they already own
stream chunking. A short buffer leaves the packet destination and cursor intact so the consumer can retry.

Pass `{ native }` to `writeSnappy` to use the Node-API, C ABI or private Wasm packet writer. The C ABI option is
`{ snappyWrite: true }`. The Rust and portable paths emit the same packets for both strategies.

Use `writeSnappyWorkers` for portable or private Wasm encoding in dedicated Workers. For shared Wasm use
`writeSharedSnappy`. Both publish packets in source order and retire their Workers when the frame finishes or stops.

Use `writeSnappyParallel` to encode a complete buffered frame with up to four native lanes. Open FFI with
`{ snappyWriteParallel: true }`. The call joins the lanes and returns the frame only after all budgets pass.
