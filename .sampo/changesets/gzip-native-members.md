---
npm/@okikio/opfs: patch
---

Use the Rust decoder for concatenated gzip when the supplied native or Wasm backend supports it. Keep one budget across
all members and retain the portable reader for earlier backends.
