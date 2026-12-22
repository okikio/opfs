---
npm/@okikio/opfs: patch
---

Read and write raw LZO1X blocks with `@okikio/opfs/codec/lzo`. The pure TypeScript reader supports legacy blocks and
version 1 zero runs. It yields owned chunks from a stable bounded byte source. The writer produces legacy blocks
compatible with liblzo2. Use `decodeLzo1x` to wait for the complete validated block. For a complete starting example and
the source, output, and integrity contracts, see [Read and write raw LZO1X blocks](docs/codec/lzo.md).
