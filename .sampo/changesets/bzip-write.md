---
npm/@okikio/opfs: minor
---

Use `createBzipEncoder` from `@okikio/opfs/codec/bzip` to stream one BZh1 member from a stable byte source. The portable
writer bounds source blocks and output chunks, includes block and member checksums, and exposes a terminal work receipt.
