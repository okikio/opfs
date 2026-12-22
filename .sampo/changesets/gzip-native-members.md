---
npm/@okikio/opfs: patch
---

Use the Rust decoder for concatenated gzip when the supplied native or Wasm backend supports it. Keep one budget across
all members and retain the portable reader for earlier backends.

Pass `maxBlocks` to `decompressStream` or `decompressSharedDeflate` to cap the DEFLATE blocks processed across an entire
gzip sequence. Empty members use the same budget because their empty blocks still require parsing. The option also
applies to zlib and raw DEFLATE readers. The [compression guide](docs/codec/native.md) shows how to apply the block cap
alongside a decoded-byte budget.
